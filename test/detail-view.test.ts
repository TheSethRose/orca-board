import { describe, expect, test } from "bun:test";
import type { HistoryEntry } from "../src/detail";
import { historyRows, safeHref } from "../src/detail-view";

describe("safeHref", () => {
  test.each([
    ["https://github.com/acme/web/pull/214", "https://github.com/acme/web/pull/214"],
    ["http://example.test/a?b=1", "http://example.test/a?b=1"],
    ["HTTPS://EXAMPLE.TEST/x", "https://example.test/x"],
  ])("allows %p", (url, expected) => {
    expect(safeHref(url)).toBe(expected);
  });

  test.each([
    ["javascript:alert(1)"],
    [" javascript:alert(1)"],
    ["JaVaScRiPt:alert(1)"],
    ["data:text/html,<b>x</b>"],
    ["ftp://example.test/file"],
    ["//example.test/x"],
    ["/relative/path"],
    ["not a url"],
    [""],
    [null],
    [42],
  ])("rejects %p", (url) => {
    expect(safeHref(url)).toBeNull();
  });
});

const entry = (over: Partial<HistoryEntry>): HistoryEntry => ({
  id: "e",
  kind: "comment",
  author: "atlas",
  authorKind: "bot",
  at: 1_000,
  text: "Hello",
  ...over,
});

describe("historyRows", () => {
  test("lists newest first", () => {
    const rows = historyRows([
      entry({ id: "a", at: 1_000 }),
      entry({ id: "b", at: 3_000 }),
      entry({ id: "c", at: 2_000 }),
    ]);
    expect(rows.map((r) => r.id)).toEqual(["b", "c", "a"]);
  });

  test("keeps the later entry first when times match", () => {
    const rows = historyRows([entry({ id: "first", at: 5 }), entry({ id: "second", at: 5 })]);
    expect(rows.map((r) => r.id)).toEqual(["second", "first"]);
  });

  test("names who did it", () => {
    const rows = historyRows([
      entry({ id: "bot", author: "nova", authorKind: "bot", at: 4 }),
      entry({ id: "you", author: "Seth", authorKind: "you", at: 3 }),
      entry({ id: "orca", author: "", authorKind: "orca", at: 2 }),
      entry({ id: "unknown", author: "", authorKind: "unknown", at: 1 }),
    ]);
    expect(rows.map((r) => r.who)).toEqual(["nova", "You", "Orca", "Someone"]);
  });

  test("marks comments apart from events", () => {
    const rows = historyRows([
      entry({ id: "c", kind: "comment", at: 2 }),
      entry({ id: "s", kind: "status", at: 1 }),
    ]);
    expect(rows.map((r) => r.isComment)).toEqual([true, false]);
  });

  test("does not change the list it was given", () => {
    const history = [entry({ id: "a", at: 1 }), entry({ id: "b", at: 2 })];
    historyRows(history);
    expect(history.map((h) => h.id)).toEqual(["a", "b"]);
  });
});
