import { describe, expect, test } from "bun:test";
import {
  buildBoard,
  COLUMNS,
  moveColumnKey,
  orderedColumnKeys,
  parseColumnOrder,
} from "../src/board";

const DEFAULT_KEYS = COLUMNS.map((column) => column.key);

describe("parseColumnOrder", () => {
  test("reads a saved order", () => {
    expect(parseColumnOrder('["done","needs_you"]')).toEqual(["done", "needs_you"]);
  });

  test("reads a saved empty list as an empty order", () => {
    expect(parseColumnOrder("[]")).toEqual([]);
  });

  test("keeps the first place of a repeated id", () => {
    expect(parseColumnOrder('["done","needs_you","done"]')).toEqual(["done", "needs_you"]);
  });

  test("keeps an id with no matching column in the list", () => {
    expect(parseColumnOrder('["ghost","done"]')).toEqual(["ghost", "done"]);
  });

  test.each([
    ["nothing stored", null],
    ["empty", ""],
    ["not JSON", "not json"],
    ["a JSON object", "{}"],
    ["a JSON string", '"done"'],
    ["a number entry", '["done",7]'],
    ["a null entry", '["done",null]'],
    ["an object entry", '["done",{}]'],
    ["a blank entry", '["done",""]'],
    ["a spaces entry", '["done","  "]'],
  ])("reads %s as no saved order", (_label, stored) => {
    expect(parseColumnOrder(stored)).toBeNull();
  });
});

describe("orderedColumnKeys", () => {
  test("with no saved order gives the default order", () => {
    expect(orderedColumnKeys(DEFAULT_KEYS, null)).toEqual(DEFAULT_KEYS);
    expect(orderedColumnKeys(DEFAULT_KEYS, [])).toEqual(DEFAULT_KEYS);
    expect(orderedColumnKeys(DEFAULT_KEYS, parseColumnOrder(null))).toEqual(DEFAULT_KEYS);
  });

  test("a full saved order applies as saved", () => {
    const saved = ["done", "planned", "waiting", "in_progress", "needs_you"];
    expect(orderedColumnKeys(DEFAULT_KEYS, saved)).toEqual(saved);
  });

  test("a partial saved order keeps its sequence, then the rest in default order", () => {
    expect(orderedColumnKeys(DEFAULT_KEYS, ["done", "needs_you"])).toEqual([
      "done",
      "needs_you",
      "in_progress",
      "waiting",
      "planned",
    ]);
  });

  test("saved ids with no matching column are ignored", () => {
    expect(orderedColumnKeys(DEFAULT_KEYS, ["ghost", "done", "also_ghost"])).toEqual([
      "done",
      "needs_you",
      "in_progress",
      "waiting",
      "planned",
    ]);
  });

  test("a new column not in the saved list appends at the end", () => {
    const defaults = [...DEFAULT_KEYS, "review"];
    expect(orderedColumnKeys(defaults, ["done", "needs_you"])).toEqual([
      "done",
      "needs_you",
      "in_progress",
      "waiting",
      "planned",
      "review",
    ]);
  });

  test("repeated saved ids show once, at their saved place", () => {
    expect(orderedColumnKeys(DEFAULT_KEYS, ["done", "done", "planned"])).toEqual([
      "done",
      "planned",
      "needs_you",
      "in_progress",
      "waiting",
    ]);
  });

  test("malformed stored values fall back to the default order", () => {
    for (const stored of ["not json", "{}", '"done"', '["done",7]', '[""]']) {
      expect(orderedColumnKeys(DEFAULT_KEYS, parseColumnOrder(stored))).toEqual(DEFAULT_KEYS);
    }
  });

  test("ordering does not change the saved list or the default list", () => {
    // Purity is what lets a load keep a temporarily absent column's saved place:
    // nothing here rewrites the stored list, only a drop saves a new one.
    const saved = ["ghost", "done"];
    const defaults = [...DEFAULT_KEYS];
    orderedColumnKeys(defaults, saved);
    expect(saved).toEqual(["ghost", "done"]);
    expect(defaults).toEqual(DEFAULT_KEYS);
  });
});

describe("moveColumnKey", () => {
  const keys = ["needs_you", "in_progress", "waiting", "planned", "done"];

  test("moves a column to the front", () => {
    expect(moveColumnKey(keys, "done", 0)).toEqual([
      "done",
      "needs_you",
      "in_progress",
      "waiting",
      "planned",
    ]);
  });

  test("moves a column to the end", () => {
    expect(moveColumnKey(keys, "needs_you", 4)).toEqual([
      "in_progress",
      "waiting",
      "planned",
      "done",
      "needs_you",
    ]);
  });

  test("moves a column to the middle", () => {
    expect(moveColumnKey(keys, "done", 2)).toEqual([
      "needs_you",
      "in_progress",
      "done",
      "waiting",
      "planned",
    ]);
  });

  test("dropping where it already sits changes nothing", () => {
    expect(moveColumnKey(keys, "waiting", 2)).toEqual(keys);
  });

  test("an insertion past either end clamps to that end", () => {
    expect(moveColumnKey(keys, "done", -3)).toEqual([
      "done",
      "needs_you",
      "in_progress",
      "waiting",
      "planned",
    ]);
    expect(moveColumnKey(keys, "needs_you", 99)).toEqual([
      "in_progress",
      "waiting",
      "planned",
      "done",
      "needs_you",
    ]);
  });

  test("an unknown column leaves the order unchanged", () => {
    expect(moveColumnKey(keys, "ghost", 0)).toEqual(keys);
  });

  test("the list it is given is not changed", () => {
    const given = [...keys];
    moveColumnKey(given, "done", 0);
    expect(given).toEqual(keys);
  });
});

describe("buildBoard with a saved column order", () => {
  const now = 100 * 86_400_000;
  const titles = (board: ReturnType<typeof buildBoard>) =>
    board.columns.map((column) => column.title);

  test("shows the columns in the saved order, counts intact", () => {
    const board = buildBoard([], { now, columnOrder: ["done", "needs_you"] });
    expect(titles(board)).toEqual(["Done", "Needs you", "In progress", "Waiting", "Planned"]);
  });

  test("a saved id with no column is ignored and the rest still apply", () => {
    const board = buildBoard([], { now, columnOrder: ["ghost", "planned"] });
    expect(titles(board)).toEqual(["Planned", "Needs you", "In progress", "Waiting", "Done"]);
  });

  test("with malformed saved order the board shows the default order", () => {
    const board = buildBoard([], { now, columnOrder: parseColumnOrder('["done",7]') });
    expect(titles(board)).toEqual(["Needs you", "In progress", "Waiting", "Planned", "Done"]);
  });
});
