import { expect, test } from "bun:test";
import { buildBoard } from "../src/board";
import { readFixture } from "../src/fixture";

const text = await Bun.file(new URL("../fixtures/items.json", import.meta.url)).text();

test("the fake fixture fills every column after rebasing to now", () => {
  const now = Date.now();
  const items = readFixture(text, now);
  expect(Math.max(...items.map((i) => i.changedAt))).toBe(now - 4 * 60_000);
  const counts = buildBoard(items, { now }).columns.map((c) => [c.key, c.items.length]);
  expect(counts).toEqual([
    ["needs_you", 2],
    ["in_progress", 3],
    ["waiting", 2],
    ["planned", 3],
    ["done", 3],
  ]);
});

test("a fixture that is not an array of pages is rejected", () => {
  expect(() => readFixture("{}", 0)).toThrow();
  expect(() => readFixture("nope", 0)).toThrow();
});
