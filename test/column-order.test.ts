import { describe, expect, test } from "bun:test";
import {
  buildBoard,
  COLUMNS,
  excludeHiddenBots,
  type Item,
  initialColumnSettings,
  insertionSlot,
  mergeVisibleOrder,
  moveColumnKey,
  orderedColumnKeys,
  parseColumnOrder,
  parseColumnSettings,
  setBotHidden,
  setColumnHidden,
  visibleColumnKeys,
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

describe("parseColumnSettings", () => {
  test("reads a saved settings value", () => {
    expect(parseColumnSettings('{"order":["done"],"hidden":["waiting"]}')).toEqual({
      order: ["done"],
      hidden: ["waiting"],
      hiddenBots: [],
    });
  });

  test("reads missing fields as empty lists", () => {
    expect(parseColumnSettings("{}")).toEqual({ order: [], hidden: [], hiddenBots: [] });
    expect(parseColumnSettings('{"hidden":["done"]}')).toEqual({
      order: [],
      hidden: ["done"],
      hiddenBots: [],
    });
  });

  test("keeps valid entries and drops unusable ones, field by field", () => {
    expect(
      parseColumnSettings('{"order":["done",7,null,"planned","done"," "],"hidden":"waiting"}'),
    ).toEqual({ order: ["done", "planned"], hidden: [], hiddenBots: [] });
    expect(parseColumnSettings('{"order":"done","hidden":["waiting",7,"waiting"]}')).toEqual({
      order: [],
      hidden: ["waiting"],
      hiddenBots: [],
    });
  });

  test.each([
    ["nothing stored", null],
    ["empty", ""],
    ["not JSON", "not json"],
    ["a JSON array", "[]"],
    ["a JSON string", '"done"'],
    ["a JSON number", "7"],
  ])("reads %s as no settings", (_label, stored) => {
    expect(parseColumnSettings(stored)).toBeNull();
  });
});

describe("initialColumnSettings", () => {
  test("with nothing stored gives defaults", () => {
    expect(initialColumnSettings(null, null)).toEqual({ order: [], hidden: [], hiddenBots: [] });
    expect(initialColumnSettings(null, "not json")).toEqual({
      order: [],
      hidden: [],
      hiddenBots: [],
    });
  });

  test("folds an older order-only value into the shared shape", () => {
    expect(initialColumnSettings(null, '["planned","needs_you"]')).toEqual({
      order: ["planned", "needs_you"],
      hidden: [],
      hiddenBots: [],
    });
  });

  test("the shared store wins over the older value", () => {
    expect(initialColumnSettings('{"order":["done"],"hidden":["waiting"]}', '["planned"]')).toEqual(
      {
        order: ["done"],
        hidden: ["waiting"],
        hiddenBots: [],
      },
    );
  });

  test("an unusable shared value means defaults, not the older value", () => {
    expect(initialColumnSettings("not json", '["planned"]')).toEqual({
      order: [],
      hidden: [],
      hiddenBots: [],
    });
  });
});

describe("visibleColumnKeys and setColumnHidden", () => {
  test("applies the saved order among the visible columns and excludes hidden ones", () => {
    const settings = { order: ["done", "needs_you"], hidden: ["needs_you"], hiddenBots: [] };
    expect(visibleColumnKeys(DEFAULT_KEYS, settings)).toEqual([
      "done",
      "in_progress",
      "waiting",
      "planned",
    ]);
  });

  test("a hidden column keeps its saved place when shown again", () => {
    const hiddenDone = { order: ["done", "needs_you"], hidden: ["done"], hiddenBots: [] };
    expect(visibleColumnKeys(DEFAULT_KEYS, hiddenDone)).toEqual([
      "needs_you",
      "in_progress",
      "waiting",
      "planned",
    ]);
    const shown = setColumnHidden(hiddenDone, "done", false);
    expect(visibleColumnKeys(DEFAULT_KEYS, shown)).toEqual([
      "done",
      "needs_you",
      "in_progress",
      "waiting",
      "planned",
    ]);
  });

  test("a new column not in the saved order is visible at the end", () => {
    const defaults = [...DEFAULT_KEYS, "review"];
    const settings = { order: ["done"], hidden: ["done"], hiddenBots: [] };
    expect(visibleColumnKeys(defaults, settings)).toEqual([
      "needs_you",
      "in_progress",
      "waiting",
      "planned",
      "review",
    ]);
    expect(visibleColumnKeys(defaults, setColumnHidden(settings, "done", false))).toEqual([
      "done",
      "needs_you",
      "in_progress",
      "waiting",
      "planned",
      "review",
    ]);
  });

  test("hiding every column leaves none visible", () => {
    const settings = {
      order: [...DEFAULT_KEYS],
      hidden: [...DEFAULT_KEYS],
      hiddenBots: [],
    };
    expect(visibleColumnKeys(DEFAULT_KEYS, settings)).toEqual([]);
  });

  test("hiding twice keeps one entry, showing a shown column changes nothing", () => {
    const once = setColumnHidden(null, "done", true);
    expect(once).toEqual({ order: [], hidden: ["done"], hiddenBots: [] });
    expect(setColumnHidden(once, "done", true)).toEqual(once);
    expect(setColumnHidden(once, "waiting", false)).toEqual(once);
  });

  test("hiding does not change the saved order", () => {
    const settings = { order: ["done", "needs_you"], hidden: [] as string[], hiddenBots: [] };
    expect(setColumnHidden(settings, "planned", true)).toEqual({
      order: ["done", "needs_you"],
      hidden: ["planned"],
      hiddenBots: [],
    });
  });

  test("with no settings every column shows in default order", () => {
    expect(visibleColumnKeys(DEFAULT_KEYS, null)).toEqual(DEFAULT_KEYS);
  });
});

describe("buildBoard with saved column settings", () => {
  const now = 100 * 86_400_000;
  const titles = (board: ReturnType<typeof buildBoard>) =>
    board.columns.map((column) => column.title);

  test("shows the columns in the saved order", () => {
    const board = buildBoard([], {
      now,
      columnSettings: { order: ["done", "needs_you"], hidden: [], hiddenBots: [] },
    });
    expect(titles(board)).toEqual(["Done", "Needs you", "In progress", "Waiting", "Planned"]);
  });

  test("a saved id with no column is ignored and the rest still apply", () => {
    const board = buildBoard([], {
      now,
      columnSettings: { order: ["ghost", "planned"], hidden: [], hiddenBots: [] },
    });
    expect(titles(board)).toEqual(["Planned", "Needs you", "In progress", "Waiting", "Done"]);
  });

  test("hidden columns are not rendered and the rest keep their saved order", () => {
    const board = buildBoard([], {
      now,
      columnSettings: {
        order: ["done", "needs_you"],
        hidden: ["needs_you", "done"],
        hiddenBots: [],
      },
    });
    expect(titles(board)).toEqual(["In progress", "Waiting", "Planned"]);
  });

  test("with malformed saved settings the board shows the default order", () => {
    const board = buildBoard([], {
      now,
      columnSettings: parseColumnSettings('{"order":"done","hidden":7}'),
    });
    expect(titles(board)).toEqual(["Needs you", "In progress", "Waiting", "Planned", "Done"]);
  });
});

describe("hidden bots in the shared settings", () => {
  const now = 100 * 86_400_000;
  const botItem = (id: string, owner: string, status: Item["status"] = "in_progress"): Item => ({
    id,
    number: null,
    title: id,
    status,
    owner,
    assignee: null,
    assigneeKind: null,
    doneMeans: null,
    description: null,
    snoozedUntil: null,
    changedAt: now,
    createdAt: 0,
    closedAt: null,
    pr: null,
    questions: [],
    wait: null,
    workers: null,
  });
  const botItems = [
    botItem("a", "atlas"),
    botItem("e", "ember"),
    botItem("n", "nova", "waiting"),
    botItem("q", "quill"),
  ];
  const ownersShown = (board: ReturnType<typeof buildBoard>) =>
    [...new Set(board.columns.flatMap((column) => column.items.map((item) => item.owner)))].sort();

  test("reads hidden bots, drops unusable entries and repeats, keeps unknown names", () => {
    expect(parseColumnSettings('{"hiddenBots":["ember","nova","ember",7,"ghost"," "]}')).toEqual({
      order: [],
      hidden: [],
      hiddenBots: ["ember", "nova", "ghost"],
    });
    expect(parseColumnSettings('{"hiddenBots":"ember"}')).toEqual({
      order: [],
      hidden: [],
      hiddenBots: [],
    });
    expect(parseColumnSettings('{"order":["done"]}')).toEqual({
      order: ["done"],
      hidden: [],
      hiddenBots: [],
    });
  });

  test("an older settings value with no hidden bots reads as none hidden", () => {
    expect(parseColumnSettings('{"order":["done"],"hidden":["waiting"]}')).toEqual({
      order: ["done"],
      hidden: ["waiting"],
      hiddenBots: [],
    });
    expect(initialColumnSettings(null, '["planned"]')).toEqual({
      order: ["planned"],
      hidden: [],
      hiddenBots: [],
    });
  });

  test("hiding and showing a bot toggles only its entry and keeps unknown names", () => {
    const base = { order: ["done"], hidden: ["waiting"], hiddenBots: ["ghost"] };
    const hiddenEmber = setBotHidden(base, "ember", true);
    expect(hiddenEmber).toEqual({
      order: ["done"],
      hidden: ["waiting"],
      hiddenBots: ["ghost", "ember"],
    });
    expect(setBotHidden(hiddenEmber, "ember", true)).toEqual(hiddenEmber);
    expect(setBotHidden(hiddenEmber, "ember", false)).toEqual(base);
    // The picker state comes straight from this list.
    expect(hiddenEmber.hiddenBots.includes("ember")).toBe(true);
    expect(base.hiddenBots.includes("ember")).toBe(false);
  });

  test("a selected and hidden bot stays hidden, and the selection itself is unchanged", () => {
    const board = buildBoard(botItems, {
      now,
      bots: ["ember", "nova"],
      columnSettings: setBotHidden(null, "ember", true),
    });
    expect(board.selected).toEqual(["ember", "nova"]);
    expect(board.bots).toEqual(["atlas", "ember", "nova", "quill"]);
    expect(ownersShown(board)).toEqual(["nova"]);
  });

  test("with no selection every bot shows except the hidden ones", () => {
    const board = buildBoard(botItems, {
      now,
      columnSettings: { order: [], hidden: [], hiddenBots: ["ember", "nova"] },
    });
    expect(ownersShown(board)).toEqual(["atlas", "quill"]);
  });

  test("a selection with nothing hidden still works as before", () => {
    const board = buildBoard(botItems, {
      now,
      bots: ["nova"],
      columnSettings: { order: [], hidden: [], hiddenBots: [] },
    });
    expect(ownersShown(board)).toEqual(["nova"]);
  });

  test("a hidden name with no current bot matches nothing and stays stored", () => {
    const settings = { order: [], hidden: [], hiddenBots: ["ghost"] };
    expect(excludeHiddenBots(botItems, settings).map((item) => item.id)).toEqual([
      "a",
      "e",
      "n",
      "q",
    ]);
    expect(settings.hiddenBots).toEqual(["ghost"]);
    const board = buildBoard(botItems, { now, columnSettings: settings });
    expect(ownersShown(board)).toEqual(["atlas", "ember", "nova", "quill"]);
  });

  test("hidden bots come out of every column, counts included", () => {
    const board = buildBoard(botItems, {
      now,
      columnSettings: { order: [], hidden: [], hiddenBots: ["ember"] },
    });
    const counts = Object.fromEntries(board.columns.map((c) => [c.key, c.items.length]));
    expect(counts).toEqual({ needs_you: 0, in_progress: 2, waiting: 1, planned: 0, done: 0 });
  });
});

describe("mergeVisibleOrder", () => {
  test("a reorder of the visible columns keeps a hidden middle column in its slot", () => {
    const full = ["done", "needs_you", "in_progress", "waiting", "planned"];
    const merged = mergeVisibleOrder(full, ["needs_you", "waiting", "planned", "done"]);
    expect(merged).toEqual(["needs_you", "waiting", "in_progress", "planned", "done"]);
    const settings = { order: merged, hidden: ["in_progress"], hiddenBots: [] };
    expect(visibleColumnKeys(DEFAULT_KEYS, settings)).toEqual([
      "needs_you",
      "waiting",
      "planned",
      "done",
    ]);
    // Re-shown, the column returns to its saved slot among the visible ones.
    expect(
      visibleColumnKeys(DEFAULT_KEYS, setColumnHidden(settings, "in_progress", false)),
    ).toEqual(["needs_you", "waiting", "in_progress", "planned", "done"]);
  });

  test("a stored id for a currently absent column survives a reorder save", () => {
    const merged = mergeVisibleOrder(["ghost", "done", "needs_you"], ["needs_you", "done"]);
    expect(merged).toEqual(["ghost", "needs_you", "done"]);
    expect(merged).toContain("ghost");
  });

  test("with no saved order the visible order is the merged order", () => {
    expect(mergeVisibleOrder([], ["done", "needs_you"])).toEqual(["done", "needs_you"]);
  });

  test("visible columns missing from a partial saved order append in their new sequence", () => {
    expect(mergeVisibleOrder(["done"], ["needs_you", "done", "in_progress"])).toEqual([
      "needs_you",
      "done",
      "in_progress",
    ]);
  });

  test("an unchanged visible order leaves the full order unchanged", () => {
    const full = ["done", "needs_you", "waiting"];
    expect(mergeVisibleOrder(full, ["done", "waiting"])).toEqual(full);
  });
});

describe("insertionSlot", () => {
  const rect = (key: string, left: number, top: number) => ({
    key,
    left,
    top,
    width: 280,
    height: 400,
  });
  // Two columns per row. The dragged column sits alone on the third row.
  const wrapped = [
    rect("needs_you", 0, 0),
    rect("in_progress", 300, 0),
    rect("waiting", 0, 420),
    rect("planned", 300, 420),
    rect("done", 0, 840),
  ];

  test("a pointer over the second row marks a slot in that row, not by raw X", () => {
    expect(insertionSlot(wrapped, "done", 100, 500)).toEqual({
      index: 2,
      targetKey: "waiting",
      before: true,
    });
    expect(insertionSlot(wrapped, "done", 500, 500)).toEqual({
      index: 4,
      targetKey: "planned",
      before: false,
    });
  });

  test("a pointer over the first row marks a slot in that row", () => {
    expect(insertionSlot(wrapped, "done", 100, 100)).toEqual({
      index: 0,
      targetKey: "needs_you",
      before: true,
    });
    expect(insertionSlot(wrapped, "done", 500, 100)).toEqual({
      index: 2,
      targetKey: "in_progress",
      before: false,
    });
  });

  test("a pointer in the gap between rows takes the next row", () => {
    expect(insertionSlot(wrapped, "done", 100, 410)).toEqual({
      index: 2,
      targetKey: "waiting",
      before: true,
    });
  });

  test("one row behaves as a plain left-to-right insertion", () => {
    const row = [rect("a", 0, 0), rect("b", 300, 0), rect("c", 600, 0)];
    expect(insertionSlot(row, "b", 50, 10)).toEqual({ index: 0, targetKey: "a", before: true });
    expect(insertionSlot(row, "b", 800, 10)).toEqual({ index: 2, targetKey: "c", before: false });
  });

  test("two stacked columns insert by vertical midpoint, dragging down", () => {
    const stacked = [rect("a", 0, 0), rect("b", 0, 420)];
    // Pointer below b's midpoint (620) but at the left edge: after b, not by X.
    expect(insertionSlot(stacked, "a", 10, 700)).toEqual({
      index: 1,
      targetKey: "b",
      before: false,
    });
    // Pointer above b's midpoint but at the right edge: before b, not by X.
    expect(insertionSlot(stacked, "a", 500, 500)).toEqual({
      index: 0,
      targetKey: "b",
      before: true,
    });
  });

  test("two stacked columns insert by vertical midpoint, dragging up", () => {
    const stacked = [rect("a", 0, 0), rect("b", 0, 420)];
    // Pointer above a's midpoint (200) but at the right edge: before a, not by X.
    expect(insertionSlot(stacked, "b", 500, 100)).toEqual({
      index: 0,
      targetKey: "a",
      before: true,
    });
    // Pointer below a's midpoint but at the left edge: after a, not by X.
    expect(insertionSlot(stacked, "b", 10, 300)).toEqual({
      index: 1,
      targetKey: "a",
      before: false,
    });
  });

  test("two visible columns side by side use the horizontal midpoint, not the stack rule", () => {
    const pair = [rect("a", 0, 0), rect("b", 300, 0)];
    // Past the second column's horizontal midpoint on the same row: after it.
    expect(insertionSlot(pair, "a", 500, 100)).toEqual({
      index: 1,
      targetKey: "b",
      before: false,
    });
    // Back before that midpoint: before it.
    expect(insertionSlot(pair, "a", 100, 100)).toEqual({
      index: 0,
      targetKey: "b",
      before: true,
    });
  });

  test("with no other columns there is no marked target", () => {
    expect(insertionSlot([rect("done", 0, 0)], "done", 10, 10)).toEqual({
      index: 0,
      targetKey: null,
      before: true,
    });
  });
});
