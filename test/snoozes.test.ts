import { describe, expect, test } from "bun:test";
import { buildBoard, type Item, normalizeItem, parsePage, snoozedReturnLabel } from "../src/board";
import { readFixture } from "../src/fixture";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const now = 100 * DAY;

const item = (over: Partial<Item>): Item => ({
  id: "itm",
  number: null,
  title: "Write release notes",
  status: "planned",
  owner: "atlas",
  assignee: null,
  doneMeans: null,
  changedAt: now - HOUR,
  closedAt: null,
  pr: null,
  questions: [],
  ...over,
  description: over.description ?? null,
  snoozedUntil: over.snoozedUntil ?? null,
  wait: over.wait ?? null,
});

const columnIds = (board: ReturnType<typeof buildBoard>, key: string) =>
  board.columns.find((column) => column.key === key)?.items.map((entry) => entry.id);

const page = (items: object[]) => parsePage(JSON.stringify({ ok: true, result: { items } })).items;

const rawSnoozed = (snoozedUntil: unknown) => ({
  uid: "itm_snoozed",
  number: 40,
  owner: { name: "atlas" },
  title: "Snoozed card",
  status: "planned",
  lastActivityAt: now - HOUR,
  snoozedUntil,
});

describe("snooze shape from the CLI list reply", () => {
  test("a future return time reads as that time in ms", () => {
    const parsed = normalizeItem(rawSnoozed(now + 2 * DAY));
    expect(parsed?.snoozedUntil).toBe(now + 2 * DAY);
  });

  test.each([
    ["null", null],
    ["absent", undefined],
    ["not a number", "tomorrow"],
  ])("a %s snooze reads as no snooze", (_, snoozedUntil) => {
    const raw = { ...rawSnoozed(snoozedUntil) };
    if (snoozedUntil === undefined) delete (raw as { snoozedUntil?: unknown }).snoozedUntil;
    expect(normalizeItem(raw)?.snoozedUntil).toBeNull();
  });
});

describe("future snoozes on the board", () => {
  test("a future snooze leaves its column count and waits in the snoozed list", () => {
    const snoozed = item({ id: "snoozed", snoozedUntil: now + DAY });
    const normal = item({ id: "normal" });
    const snoozedUrgent = item({
      id: "urgent",
      status: "needs_you",
      snoozedUntil: now + HOUR,
    });
    const board = buildBoard([snoozed, normal, snoozedUrgent], { now });
    expect(columnIds(board, "planned")).toEqual(["normal"]);
    expect(columnIds(board, "needs_you")).toEqual([]);
    // Soonest return first, whatever the column was.
    expect(board.snoozed.map((entry) => entry.id)).toEqual(["urgent", "snoozed"]);
  });

  test("an expired snooze keeps the card counted and out of the snoozed list", () => {
    const past = item({ id: "past", snoozedUntil: now - HOUR });
    const atNow = item({ id: "at-now", snoozedUntil: now });
    const board = buildBoard([past, atNow], { now });
    expect(columnIds(board, "planned")?.sort()).toEqual(["at-now", "past"]);
    expect(board.snoozed).toEqual([]);
  });

  test("the snoozed list carries the return time", () => {
    const snoozed = item({ id: "snoozed", snoozedUntil: now + 3 * HOUR });
    const board = buildBoard([snoozed], { now });
    expect(board.snoozed).toHaveLength(1);
    expect(board.snoozed[0]?.snoozedUntil).toBe(now + 3 * HOUR);
    expect(snoozedReturnLabel(board.snoozed[0] as Item, now)).toBe("in 3h");
    expect(snoozedReturnLabel(item({ snoozedUntil: now - HOUR }), now)).toBeNull();
    expect(snoozedReturnLabel(item({ snoozedUntil: null }), now)).toBeNull();
  });

  test("a snoozed card still counts as an unfinished prerequisite", () => {
    const blocker = item({
      id: "blocker",
      number: 37,
      title: "1. Foundation",
      snoozedUntil: now + DAY,
    });
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: "Depends on: [atlas #37](item:37)",
    });
    const board = buildBoard([blocker, card], { now });
    expect(columnIds(board, "planned")).toEqual(["card"]);
    expect(board.snoozed.map((entry) => entry.id)).toEqual(["blocker"]);
    expect(board.dependencies.get("card")?.blockedLabel).toBe("Blocked by atlas #37");
  });

  test("the snoozed list follows the bot pick, and a snoozed-only bot stays listed", () => {
    const snoozed = item({ id: "snoozed", owner: "atlas", snoozedUntil: now + DAY });
    const other = item({ id: "other", owner: "nova", snoozedUntil: now + DAY });
    const board = buildBoard([snoozed, other], { now, bots: ["nova"] });
    expect(board.bots).toEqual(["atlas", "nova"]);
    expect(board.snoozed.map((entry) => entry.id)).toEqual(["other"]);
  });

  test("a canceled card is in neither the columns nor the snoozed list", () => {
    const board = buildBoard([item({ id: "gone", status: "canceled", snoozedUntil: now + DAY })], {
      now,
    });
    expect(board.columns.flatMap((column) => column.items)).toEqual([]);
    expect(board.snoozed).toEqual([]);
  });
});

describe("restore through a refreshed payload", () => {
  test("a refreshed payload with the snooze cleared puts the card back", () => {
    const first = buildBoard(page([rawSnoozed(now + DAY)]), { now });
    expect(columnIds(first, "planned")).toEqual([]);
    expect(first.snoozed.map((entry) => entry.id)).toEqual(["itm_snoozed"]);

    const cleared = buildBoard(page([rawSnoozed(null)]), { now });
    expect(columnIds(cleared, "planned")).toEqual(["itm_snoozed"]);
    expect(cleared.snoozed).toEqual([]);

    const absent = buildBoard(page([rawSnoozed(undefined)]), { now });
    expect(columnIds(absent, "planned")).toEqual(["itm_snoozed"]);
    expect(absent.snoozed).toEqual([]);
  });

  test("a refreshed payload past the return time puts the card back", () => {
    const first = buildBoard(page([rawSnoozed(now + HOUR)]), { now });
    expect(first.snoozed.map((entry) => entry.id)).toEqual(["itm_snoozed"]);

    const past = buildBoard(page([rawSnoozed(now - HOUR)]), { now });
    expect(columnIds(past, "planned")).toEqual(["itm_snoozed"]);
    expect(past.snoozed).toEqual([]);
  });

  test("refreshed fixture payloads snooze, clear, and expire the same way", () => {
    const base = 1_000_000_000;
    const fixture = (snoozedUntil: number | null) =>
      JSON.stringify([
        {
          ok: true,
          result: {
            items: [
              {
                uid: "itm_snoozed",
                number: 40,
                owner: { name: "atlas" },
                title: "Snoozed card",
                status: "planned",
                lastActivityAt: base,
                snoozedUntil,
              },
              {
                uid: "itm_normal",
                number: 41,
                owner: { name: "atlas" },
                title: "Normal card",
                status: "planned",
                lastActivityAt: base - 1_000,
              },
            ],
          },
        },
      ]);

    const snoozedBoard = buildBoard(readFixture(fixture(base + DAY), now).items, { now });
    expect(columnIds(snoozedBoard, "planned")).toEqual(["itm_normal"]);
    expect(snoozedBoard.snoozed.map((entry) => entry.id)).toEqual(["itm_snoozed"]);
    expect(snoozedBoard.snoozed[0]?.snoozedUntil).toBe(now - 4 * 60_000 + DAY);

    const clearedBoard = buildBoard(readFixture(fixture(null), now).items, { now });
    expect(columnIds(clearedBoard, "planned")?.sort()).toEqual(["itm_normal", "itm_snoozed"]);
    expect(clearedBoard.snoozed).toEqual([]);

    const expiredBoard = buildBoard(readFixture(fixture(base - HOUR), now).items, { now });
    expect(columnIds(expiredBoard, "planned")?.sort()).toEqual(["itm_normal", "itm_snoozed"]);
    expect(expiredBoard.snoozed).toEqual([]);
  });

  test("a fixture's snooze return time moves with its other times", () => {
    const pages = [
      {
        ok: true,
        result: {
          items: [
            { uid: "a", status: "planned", lastActivityAt: 10_000, snoozedUntil: 20_000 },
            { uid: "b", status: "planned", lastActivityAt: 8_000, snoozedUntil: null },
          ],
        },
      },
    ];
    const { items } = readFixture(JSON.stringify(pages), 1_000_000);
    expect(items.map((entry) => [entry.id, entry.changedAt, entry.snoozedUntil])).toEqual([
      ["a", 760_000, 770_000],
      ["b", 758_000, null],
    ]);
  });
});
