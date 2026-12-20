import { expect, test } from "bun:test";
import { buildBoard } from "../src/board";
import { readFixture } from "../src/fixture";

const text = await Bun.file(new URL("../fixtures/items.json", import.meta.url)).text();

test("the fake fixture fills every column after rebasing to now", () => {
  const now = Date.now();
  const { items, warning } = readFixture(text, now);
  expect(warning).toBeNull();
  expect(Math.max(...items.map((i) => i.changedAt))).toBe(now - 4 * 60_000);
  const counts = buildBoard(items, { now }).columns.map((c) => [c.key, c.items.length]);
  expect(counts).toEqual([
    ["needs_you", 2],
    ["in_progress", 3],
    ["waiting", 5],
    ["planned", 6],
    ["done", 4],
  ]);
});

test("a fixture that is not an array of pages is rejected", () => {
  expect(() => readFixture("{}", 0)).toThrow();
  expect(() => readFixture("nope", 0)).toThrow();
});

test("a fixture with unreadable rows reports how many were skipped", () => {
  const pages = [{ ok: true, result: { items: [{ uid: "a", status: "planned" }, { uid: "b" }] } }];
  const { items, warning } = readFixture(JSON.stringify(pages), 0);
  expect(items.map((i) => i.id)).toEqual(["a"]);
  expect(warning).toBe("1 item could not be read.");
});

test("a fixture's finish times move with its other times", () => {
  const raw = (uid: string, at: number, closedAt: number | null) => ({
    uid,
    status: "done",
    lastActivityAt: at,
    closedAt,
  });
  const pages = [{ ok: true, result: { items: [raw("a", 10_000, 9_000), raw("b", 8_000, null)] } }];
  const { items } = readFixture(JSON.stringify(pages), 1_000_000);
  expect(items.map((i) => [i.id, i.changedAt, i.closedAt])).toEqual([
    ["a", 760_000, 759_000],
    ["b", 758_000, null],
  ]);
});
