import { describe, expect, test } from "bun:test";
import { buildBoard, type Item } from "../src/board";
import { parseItemDetail } from "../src/detail";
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
  workers: null,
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
});
const canceled = item({
  id: "itm_105",
  number: 105,
  title: "Rename the beta flag",
  status: "canceled",
  changedAt: NOW - 2 * DAY,
  closedAt: NOW - 2 * DAY,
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

  test("a lone # with no digit yet finds nothing, and digits after it match again", () => {
    expect(searchItems(loaded, "#")).toEqual([]);
    expect(searchItems(loaded, " # ")).toEqual([]);
    expect(ids("#106")).toEqual(["itm_106"]);
    expect(ids("106")).toEqual(["itm_106"]);
  });

  test("a pure number query matches by equality only, in bare and # forms", () => {
    const bigger = item({ id: "itm_1060", number: 1060, title: "Follow-up work" });
    const prBigger = item({
      id: "itm_pr1060",
      number: 77,
      title: "Rework the parser",
      pr: { number: 1060, url: "https://github.com/acme/web/pull/1060" },
    });
    const titled = item({ id: "itm_titled", number: 999, title: "Release 106 notes" });
    const pool = [bigger, prBigger, titled, oldDone];
    for (const query of ["106", "#106", " #106 "]) {
      expect(ids(query, pool)).toEqual(["itm_106"]);
    }
    expect(ids("1060", pool)).toEqual(expect.arrayContaining(["itm_1060", "itm_pr1060"]));
    expect(ids("PR #1060", pool)).toEqual(["itm_pr1060"]);
    // A title carrying the digits as words is found by its words (a text
    // query), while the pure number query above never substring-matches it.
    expect(ids("release", pool)).toEqual(["itm_titled"]);
    expect(ids("106 notes", pool)).toEqual(["itm_titled"]);
  });

  test("invalid numeric queries return nothing, never a title fallback", () => {
    const zeroTitled = item({ id: "itm_zero", number: 999, title: "Release 0 notes" });
    const hugeTitled = item({
      id: "itm_huge",
      number: 998,
      title: "Build 99999999999999999999 milestone",
    });
    const precisionTitled = item({
      id: "itm_precision",
      number: 997,
      title: "Cap 9007199254740993 reached",
    });
    const pool = [zeroTitled, hugeTitled, precisionTitled, oldDone];
    for (const query of ["#0", "0", " 0 "]) {
      expect(ids(query, pool)).toEqual([]);
    }
    expect(ids("99999999999999999999", pool)).toEqual([]);
    expect(ids("#99999999999999999999", pool)).toEqual([]);
    expect(ids("9007199254740993", pool)).toEqual([]);
    // Valid forms and mixed text queries behave as before.
    expect(ids("#106", pool)).toEqual(["itm_106"]);
    expect(ids("106", pool)).toEqual(["itm_106"]);
    expect(ids("0 notes", pool)).toEqual(["itm_zero"]);
  });

  test("exact number matches sort newest change first", () => {
    const older = item({ id: "itm_old214", number: 214, title: "Older 214", changedAt: NOW - DAY });
    const newer = item({ id: "itm_new214", number: 214, title: "Newer 214", changedAt: NOW });
    expect(searchItems([older, newer, openWork], "214").map((i) => i.id)).toEqual([
      "itm_new214",
      "itm_101",
      "itm_old214",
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
    // The row shows only evidenced closure data: the finish time from closedAt.
    // No close note is read from the list reply, so none is promised here.
    expect(closeSummary(found, NOW)).toBe("Closed 12d ago");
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

describe("evidenced close data in results", () => {
  test("a finished item with a finish time reads Closed plus that time only", () => {
    expect(isFinished(oldDone)).toBe(true);
    expect(isFinished(canceled)).toBe(true);
    expect(isFinished(openWork)).toBe(false);
    expect(closeTimeOf(oldDone)).toBe(NOW - 12 * DAY);
    expect(closeSummary(oldDone, NOW)).toBe("Closed 12d ago");
    expect(closeSummary(canceled, NOW)).toBe("Closed 2d ago");
  });

  test("a finished item with no finish time never labels its last activity as a close time", () => {
    const noFinish = item({
      id: "itm_nofinish",
      status: "canceled",
      closedAt: null,
      changedAt: NOW - 3 * DAY,
    });
    expect(closeTimeOf(noFinish)).toBeNull();
    expect(closeSummary(noFinish, NOW)).toBeNull();
  });

  test("an open item has no close line", () => {
    expect(closeSummary(openWork, NOW)).toBeNull();
    expect(closeTimeOf(openWork)).toBeNull();
  });

  test("the close note is read from the detail reply shape, and bad values read as none", () => {
    const rawItem = {
      uid: "itm_a1",
      number: 1,
      owner: { botId: "bot_1", name: "atlas" },
      title: "Finished work",
      status: "done",
      links: [],
      updatedAt: 1_000,
    };
    const noteOf = (closeNote: unknown) =>
      parseItemDetail(
        JSON.stringify({ ok: true, result: { item: { ...rawItem, closeNote }, events: [] } }),
      ).closeNote;
    expect(noteOf("Shipped.")).toBe("Shipped.");
    expect(noteOf(null)).toBeNull();
    expect(noteOf(undefined)).toBeNull();
    expect(noteOf(42)).toBeNull();
    expect(noteOf("   ")).toBeNull();
  });
});
