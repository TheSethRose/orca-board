import { describe, expect, test } from "bun:test";
import { buildBoard, type Item, parsePage } from "../src/board";
import { readFixture } from "../src/fixture";
import { closeSummary, closeTimeOf, isFinished, searchItems } from "../src/search";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const item = (overrides: Partial<Item>): Item => ({
  id: "itm_x",
  number: 1,
  title: "A task",
  status: "in_progress",
  owner: "atlas",
  assignee: null,
  assigneeKind: null,
  doneMeans: null,
  description: null,
  snoozedUntil: null,
  changedAt: NOW - 1_000,
  createdAt: NOW - DAY,
  closedAt: null,
  pr: null,
  questions: [],
  wait: null,
  ...overrides,
});

const oldDone = item({
  id: "itm_106",
  number: 106,
  title: "Migrate old analytics",
  status: "done",
  changedAt: NOW - 12 * DAY,
  closedAt: NOW - 12 * DAY,
  closeNote: "Shipped to production.",
});
const canceled = item({
  id: "itm_105",
  number: 105,
  title: "Rename the beta flag",
  status: "canceled",
  changedAt: NOW - 2 * DAY,
  closedAt: NOW - 2 * DAY,
  closeNote: "Replaced by the new flag cleanup.",
});
const openWork = item({
  id: "itm_101",
  number: 101,
  title: "Approve the pricing page copy",
  status: "needs_you",
  pr: { number: 214, url: "https://github.com/acme/web/pull/214" },
});
const loaded = [openWork, oldDone, canceled];

const ids = (query: string, items: readonly Item[] = loaded) =>
  searchItems(items, query).map((i) => i.id);

describe("search matching", () => {
  test("finds by a title word, case-insensitively", () => {
    expect(ids("analytics")).toEqual(["itm_106"]);
    expect(ids("MIGRATE")).toEqual(["itm_106"]);
    expect(ids("old analytics")).toEqual(["itm_106"]);
    expect(ids("pricing")).toEqual(["itm_101"]);
  });

  test("finds by bare number and by #number", () => {
    expect(ids("106")).toEqual(["itm_106"]);
    expect(ids("#106")).toEqual(["itm_106"]);
    expect(ids(" #105 ")).toEqual(["itm_105"]);
  });

  test("finds by bot name", () => {
    expect(ids("atlas")).toContain("itm_106");
    expect(ids("atlas")).toContain("itm_105");
    expect(ids("ATLAS")).toContain("itm_101");
    expect(ids("nova")).toEqual([]);
  });

  test("finds by qualified bot and number label", () => {
    expect(ids("atlas #106")).toEqual(["itm_106"]);
  });

  test("finds by pull request reference", () => {
    expect(ids("PR #214")).toEqual(["itm_101"]);
    expect(ids("pr 214")).toEqual(["itm_101"]);
    expect(ids("#214")).toEqual(["itm_101"]);
    expect(ids("214")).toEqual(["itm_101"]);
  });

  test("a bare number that is both an item number and a PR number finds both", () => {
    const byItemNumber = item({ id: "itm_201", number: 201, title: "Choose a host" });
    const byPrNumber = item({
      id: "itm_104",
      number: 104,
      title: "Upgrade the image pipeline",
      status: "done",
      pr: { number: 201, url: "https://github.com/acme/web/pull/201" },
      changedAt: NOW - 100,
    });
    expect(searchItems([byItemNumber, byPrNumber], "201").map((i) => i.id)).toContain("itm_104");
    expect(searchItems([byItemNumber, byPrNumber], "201").map((i) => i.id)).toContain("itm_201");
    expect(searchItems([byItemNumber, byPrNumber], "PR #201").map((i) => i.id)).toEqual([
      "itm_104",
    ]);
  });

  test("empty and unmatched queries find nothing", () => {
    expect(searchItems(loaded, "")).toEqual([]);
    expect(searchItems(loaded, "   ")).toEqual([]);
    expect(searchItems(loaded, "no such words anywhere")).toEqual([]);
  });

  test("exact number matches sort first, then newest change first", () => {
    const titleHit = item({
      id: "itm_title",
      number: 999,
      title: "Release 214 notes",
      changedAt: NOW,
    });
    expect(searchItems([titleHit, openWork], "214").map((i) => i.id)).toEqual([
      "itm_101",
      "itm_title",
    ]);
  });

  test("searching never mutates the loaded items", () => {
    const before = JSON.stringify(loaded);
    searchItems(loaded, "atlas");
    searchItems(loaded, "106");
    closeSummary(oldDone, NOW);
    expect(JSON.stringify(loaded)).toBe(before);
  });
});

describe("finished items outside the visible window", () => {
  test("the fixture loads old Done and Canceled items the board columns hide, and search finds them", async () => {
    const text = await Bun.file(new URL("../fixtures/items.json", import.meta.url)).text();
    const { items } = readFixture(text, NOW);
    const board = buildBoard(items, { now: NOW });
    const shown = board.columns.flatMap((c) => c.items.map((i) => i.id));
    // Loaded, but outside the 24-hour Done window or Canceled, so no column shows them.
    expect(items.map((i) => i.id)).toContain("itm_106");
    expect(items.map((i) => i.id)).toContain("itm_105");
    expect(shown).not.toContain("itm_106");
    expect(shown).not.toContain("itm_105");

    expect(searchItems(items, "106").map((i) => i.id)).toEqual(["itm_106"]);
    expect(searchItems(items, "#105").map((i) => i.id)).toEqual(["itm_105"]);
    expect(searchItems(items, "Migrate").map((i) => i.id)).toEqual(["itm_106"]);
    expect(searchItems(items, "beta flag").map((i) => i.id)).toEqual(["itm_105"]);

    const found = searchItems(items, "106")[0] as Item;
    expect(found.status).toBe("done");
    expect(found.closeNote).toBe("Shipped to production.");
    expect(closeSummary(found, NOW)).toContain("Closed");
    expect(closeSummary(found, NOW)).toContain("Shipped to production.");
  });

  test("searching leaves the board the window and a Done clear produce unchanged", async () => {
    const text = await Bun.file(new URL("../fixtures/items.json", import.meta.url)).text();
    const { items } = readFixture(text, NOW);
    const doneClear = { at: NOW - DAY, ids: ["itm_104"] };
    const before = buildBoard(items, { now: NOW, doneClear });
    searchItems(items, "106");
    searchItems(items, "atlas");
    const after = buildBoard(items, { now: NOW, doneClear });
    expect(after.columns.map((c) => [c.key, c.items.map((i) => i.id)])).toEqual(
      before.columns.map((c) => [c.key, c.items.map((i) => i.id)]),
    );
  });
});

describe("close reason and time", () => {
  test("a finished item reads Closed, its close time, and its reason", () => {
    expect(isFinished(oldDone)).toBe(true);
    expect(isFinished(canceled)).toBe(true);
    expect(isFinished(openWork)).toBe(false);
    expect(closeTimeOf(oldDone)).toBe(NOW - 12 * DAY);
    expect(closeSummary(oldDone, NOW)).toBe("Closed 12d ago · Shipped to production.");
    expect(closeSummary(canceled, NOW)).toBe("Closed 2d ago · Replaced by the new flag cleanup.");
  });

  test("a finished item with no close note shows the close time alone", () => {
    const noNote = item({
      id: "itm_nonote",
      status: "done",
      closedAt: NOW - DAY,
      changedAt: NOW - DAY,
      closeNote: null,
    });
    expect(closeSummary(noNote, NOW)).toBe("Closed 1d ago");
  });

  test("a finished item with no finish time falls back to its last change", () => {
    const noFinish = item({
      id: "itm_nofinish",
      status: "canceled",
      closedAt: null,
      changedAt: NOW - 3 * DAY,
      closeNote: "No longer needed.",
    });
    expect(closeTimeOf(noFinish)).toBe(NOW - 3 * DAY);
    expect(closeSummary(noFinish, NOW)).toBe("Closed 3d ago · No longer needed.");
  });

  test("an open item has no close line", () => {
    expect(closeSummary(openWork, NOW)).toBeNull();
    expect(closeTimeOf(openWork)).toBeNull();
  });

  test("the close note is read from the CLI item shape and bad values read as none", () => {
    const raw = {
      uid: "itm_a1",
      number: 1,
      owner: { botId: "bot_1", name: "atlas" },
      title: "Finished work",
      status: "done",
      links: [],
      updatedAt: 1_000,
    };
    const noteOf = (closeNote: unknown) =>
      parsePage(JSON.stringify({ ok: true, result: { items: [{ ...raw, closeNote }] } })).items[0]
        ?.closeNote;
    expect(noteOf("Shipped.")).toBe("Shipped.");
    expect(noteOf(null)).toBeNull();
    expect(noteOf(undefined)).toBeNull();
    expect(noteOf(42)).toBeNull();
    expect(noteOf("   ")).toBeNull();
  });
});
