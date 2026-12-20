import { describe, expect, test } from "bun:test";
import {
  buildBoard,
  type Item,
  normalizeItem,
  parsePage,
  SNOOZED_OVERDUE_LABEL,
  snoozedListLabel,
  snoozedReturnLabel,
} from "../src/board";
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
  workers: over.workers ?? null,
  assigneeKind: over.assigneeKind ?? null,
  createdAt: over.createdAt ?? 0,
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
    expect(snoozedListLabel(board.snoozed[0] as Item, now)).toBe("Returns in 3h");
    expect(snoozedListLabel(item({ snoozedUntil: null }), now)).toBeNull();
  });

  test("a snapshot row past its return time stays listed as overdue until the next refresh", () => {
    const normalRaw = {
      uid: "itm_normal",
      number: 41,
      owner: { name: "atlas" },
      title: "Normal card",
      status: "planned",
      lastActivityAt: now - 2 * HOUR,
      snoozedUntil: null,
    };
    const snapshot = buildBoard(page([rawSnoozed(now + 60_000), normalRaw]), { now });
    expect(columnIds(snapshot, "planned")).toEqual(["itm_normal"]);
    expect(snapshot.snoozed.map((entry) => entry.id)).toEqual(["itm_snoozed"]);

    // No refresh: the same snapshot still hides the card, and its list row is now
    // labelled overdue at the later comparison time instead of disappearing.
    const later = now + 2 * 60_000;
    expect(columnIds(snapshot, "planned")).toEqual(["itm_normal"]);
    expect(snapshot.snoozed.map((entry) => snoozedListLabel(entry, later))).toEqual([
      SNOOZED_OVERDUE_LABEL,
    ]);
    expect(SNOOZED_OVERDUE_LABEL).toBe("Return due");

    // The refreshed payload at that later time restores the card to its column.
    const refreshed = buildBoard(page([rawSnoozed(now + 60_000), normalRaw]), { now: later });
    expect(columnIds(refreshed, "planned")?.sort()).toEqual(["itm_normal", "itm_snoozed"]);
    expect(refreshed.snoozed).toEqual([]);
  });

  test("local redraws from the loaded payload keep an expired snooze hidden until refresh", () => {
    const payload = page([
      rawSnoozed(now + 60_000),
      {
        uid: "itm_normal",
        number: 41,
        owner: { name: "atlas" },
        title: "Normal card",
        status: "planned",
        lastActivityAt: now - 2 * HOUR,
        snoozedUntil: null,
      },
      {
        uid: "itm_done",
        number: 43,
        owner: { name: "atlas" },
        title: "Done card",
        status: "done",
        lastActivityAt: now - 1_800_000,
        closedAt: now - 1_800_000,
        snoozedUntil: null,
      },
    ]);
    const loaded = buildBoard(payload, { now });
    expect(columnIds(loaded, "planned")).toEqual(["itm_normal"]);
    expect(columnIds(loaded, "done")).toEqual(["itm_done"]);

    // The comparison time moves past the return time with no refresh. Redraws from the
    // same payload judge snooze visibility at the load instant, so the card stays out
    // of its column and count while the live-clock label reads overdue.
    const later = now + 2 * 60_000;
    const filterToggle = buildBoard(payload, { now: later, snoozeNow: now, bots: ["atlas"] });
    expect(columnIds(filterToggle, "planned")).toEqual(["itm_normal"]);
    expect(filterToggle.snoozed.map((entry) => entry.id)).toEqual(["itm_snoozed"]);
    expect(filterToggle.snoozed.map((entry) => snoozedListLabel(entry, later))).toEqual([
      "Return due",
    ]);
    const clearDone = buildBoard(payload, {
      now: later,
      snoozeNow: now,
      doneClear: { at: later, ids: [] },
    });
    expect(columnIds(clearDone, "done")).toEqual([]);
    expect(columnIds(clearDone, "planned")).toEqual(["itm_normal"]);
    expect(clearDone.snoozed.map((entry) => entry.id)).toEqual(["itm_snoozed"]);

    // Control: judging snooze visibility at the later time would wrongly restore it here.
    const liveClock = buildBoard(payload, { now: later });
    expect(columnIds(liveClock, "planned")?.sort()).toEqual(["itm_normal", "itm_snoozed"]);

    // A refreshed payload replaces payload and comparison instant together.
    const refreshed = buildBoard(page([rawSnoozed(now + 60_000)]), {
      now: later,
      snoozeNow: later,
    });
    expect(columnIds(refreshed, "planned")).toEqual(["itm_snoozed"]);
    expect(refreshed.snoozed).toEqual([]);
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

  test("refreshed fixture payloads snooze and clear the same way", () => {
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
  });

  test("the same fixture payload expires at a later comparison time", () => {
    const base = 1_000_000_000;
    const text = JSON.stringify([
      {
        ok: true,
        result: {
          items: [
            {
              uid: "itm_snooze_expiry",
              number: 42,
              owner: { name: "atlas" },
              title: "Expiring snoozed card",
              status: "planned",
              lastActivityAt: base,
              snoozedUntil: base + 5 * 60_000,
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
    // First load fixes the deadline one minute out (newest change reads 4 minutes ago).
    const first = buildBoard(readFixture(text, now).items, { now });
    expect(columnIds(first, "planned")).toEqual(["itm_normal"]);
    expect(first.snoozed.map((entry) => entry.id)).toEqual(["itm_snooze_expiry"]);
    expect(first.snoozed[0]?.snoozedUntil).toBe(now + 60_000);

    // The same payload loaded again two minutes later keeps that fixed deadline, so
    // the card is back in its column and count with no payload change at all.
    const later = now + 2 * 60_000;
    const secondItems = readFixture(text, later).items;
    expect(secondItems.find((entry) => entry.id === "itm_snooze_expiry")?.snoozedUntil).toBe(
      now + 60_000,
    );
    const second = buildBoard(secondItems, { now: later });
    expect(columnIds(second, "planned")?.sort()).toEqual(["itm_normal", "itm_snooze_expiry"]);
    expect(second.snoozed).toEqual([]);
  });

  test("a fixture's snooze return time fixes on first load while other times keep shifting", () => {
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
    // A later load moves the change times again, but the fixed deadline stays put.
    const again = readFixture(JSON.stringify(pages), 1_060_000).items;
    expect(again.map((entry) => [entry.id, entry.changedAt, entry.snoozedUntil])).toEqual([
      ["a", 820_000, 770_000],
      ["b", 818_000, null],
    ]);
  });
});
