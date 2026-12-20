import { describe, expect, test } from "bun:test";
import { buildBoard, type Item } from "../src/board";
import { readFixture } from "../src/fixture";
import { matchesSearch } from "../src/search";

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
const visible = loaded.filter(
  (candidate) => candidate.status !== "canceled" && candidate !== oldDone,
);

const matches = (query: string, items: readonly Item[] = loaded) =>
  items.filter((candidate) => matchesSearch(candidate, query)).map((candidate) => candidate.id);

describe("in-place search matching", () => {
  test("finds by a title word, case-insensitively", () => {
    expect(matches("analytics")).toEqual(["itm_106"]);
    expect(matches("MIGRATE")).toEqual(["itm_106"]);
    expect(matches("old analytics")).toEqual(["itm_106"]);
    expect(matches("pricing")).toEqual(["itm_101"]);
  });

  test("finds by bare number and by #number", () => {
    expect(matches("106")).toEqual(["itm_106"]);
    expect(matches("#106")).toEqual(["itm_106"]);
    expect(matches(" #105 ")).toEqual(["itm_105"]);
  });

  test("finds by bot name", () => {
    expect(matches("atlas")).toContain("itm_106");
    expect(matches("atlas")).toContain("itm_105");
    expect(matches("ATLAS")).toContain("itm_101");
    expect(matches("nova")).toEqual([]);
  });

  test("finds by qualified bot and number label", () => {
    expect(matches("atlas #106")).toEqual(["itm_106"]);
  });

  test("finds by pull request reference", () => {
    expect(matches("PR #214")).toEqual(["itm_101"]);
    expect(matches("pr 214")).toEqual(["itm_101"]);
    expect(matches("#214")).toEqual(["itm_101"]);
    expect(matches("214")).toEqual(["itm_101"]);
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
    expect(matches("201", [byItemNumber, byPrNumber])).toContain("itm_104");
    expect(matches("201", [byItemNumber, byPrNumber])).toContain("itm_201");
    expect(matches("PR #201", [byItemNumber, byPrNumber])).toEqual(["itm_104"]);
  });

  test("an empty or blank query matches every card, so clearing restores the board", () => {
    expect(matches("")).toEqual(["itm_101", "itm_106", "itm_105"]);
    expect(matches("   ")).toEqual(["itm_101", "itm_106", "itm_105"]);
  });

  test("unmatched queries match nothing", () => {
    expect(matches("no such words anywhere")).toEqual([]);
    expect(matches("nova")).toEqual([]);
  });

  test("a lone # with no digit yet matches nothing, and digits after it match again", () => {
    expect(matches("#")).toEqual([]);
    expect(matches(" # ")).toEqual([]);
    expect(matches("#106")).toEqual(["itm_106"]);
    expect(matches("106")).toEqual(["itm_106"]);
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
      expect(matches(query, pool)).toEqual(["itm_106"]);
    }
    expect(matches("1060", pool)).toEqual(expect.arrayContaining(["itm_1060", "itm_pr1060"]));
    expect(matches("PR #1060", pool)).toEqual(["itm_pr1060"]);
    // A title carrying the digits as words is found by its words (a text
    // query), while the pure number query above never substring-matches it.
    expect(matches("release", pool)).toEqual(["itm_titled"]);
    expect(matches("106 notes", pool)).toEqual(["itm_titled"]);
  });

  test("invalid numeric queries match nothing, never a title fallback", () => {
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
      expect(matches(query, pool)).toEqual([]);
    }
    expect(matches("99999999999999999999", pool)).toEqual([]);
    expect(matches("#99999999999999999999", pool)).toEqual([]);
    expect(matches("9007199254740993", pool)).toEqual([]);
    // Valid forms and mixed text queries behave as before.
    expect(matches("#106", pool)).toEqual(["itm_106"]);
    expect(matches("106", pool)).toEqual(["itm_106"]);
    expect(matches("0 notes", pool)).toEqual(["itm_zero"]);
  });

  test("filtering never mutates the loaded items", () => {
    const before = JSON.stringify(loaded);
    matchesSearch(openWork, "atlas");
    matchesSearch(oldDone, "106");
    expect(JSON.stringify(loaded)).toBe(before);
  });
});

describe("search scope is the visible board only", () => {
  test("finished work outside the visible window is not in search scope", async () => {
    const text = await Bun.file(new URL("../fixtures/items.json", import.meta.url)).text();
    const { items } = readFixture(text, NOW);
    const board = buildBoard(items, { now: NOW });
    const shown = board.columns.flatMap((column) => column.items);
    // Loaded, but outside the 24-hour Done window or Canceled, so no column
    // shows them and the in-place filter never sees them. The old search
    // pop-up found these; finding a finished card beyond the visible window
    // is no longer claimed by search.
    expect(items.map((candidate) => candidate.id)).toContain("itm_106");
    expect(shown.map((candidate) => candidate.id)).not.toContain("itm_106");
    expect(shown.map((candidate) => candidate.id)).not.toContain("itm_105");
    expect(matches("106", shown)).toEqual([]);
    expect(matches("Migrate", shown)).toEqual([]);
    expect(matches("beta flag", shown)).toEqual([]);
  });

  test("filtering the visible columns leaves the board the window and a Done clear produce unchanged", async () => {
    const text = await Bun.file(new URL("../fixtures/items.json", import.meta.url)).text();
    const { items } = readFixture(text, NOW);
    const doneClear = { at: NOW - DAY, ids: ["itm_104"] };
    const before = buildBoard(items, { now: NOW, doneClear });
    const shown = before.columns.flatMap((column) => column.items);
    matches("106", shown);
    matches("atlas", shown);
    const after = buildBoard(items, { now: NOW, doneClear });
    expect(
      after.columns.map((column) => [column.key, column.items.map((candidate) => candidate.id)]),
    ).toEqual(
      before.columns.map((column) => [column.key, column.items.map((candidate) => candidate.id)]),
    );
  });

  test("the visible set the filter narrows keeps matching cards in their own columns", () => {
    const board = buildBoard(visible, { now: NOW });
    const kept = board.columns.map((column) => [
      column.key,
      column.items
        .filter((candidate) => matchesSearch(candidate, "pricing"))
        .map((candidate) => candidate.id),
    ]);
    expect(kept).toContainEqual(["needs_you", ["itm_101"]]);
    const cleared = board.columns.map((column) => [
      column.key,
      column.items
        .filter((candidate) => matchesSearch(candidate, ""))
        .map((candidate) => candidate.id),
    ]);
    expect(cleared).toContainEqual(["needs_you", ["itm_101"]]);
  });
});
