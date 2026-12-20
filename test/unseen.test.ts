import { describe, expect, test } from "bun:test";
import detailFixture from "../fixtures/item-detail.json";
import { parsePage } from "../src/board";
import type { HistoryEntry } from "../src/detail";
import { parseItemDetail } from "../src/detail";
import { LAST_VIEWED_KEY, type SeenStorage, UnseenTracker, viewedFromHistory } from "../src/unseen";

const fakeStorage = (): SeenStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
};

const entry = (over: Partial<HistoryEntry>): HistoryEntry => ({
  id: "e1",
  kind: "comment",
  author: "atlas",
  authorKind: "bot",
  at: 1_000,
  text: "text",
  ...over,
});

/** History where a bot event is newest, then Seth writes the newest event overall. */
const botThenYou = [
  entry({ id: "e1", at: 1_000 }),
  entry({ id: "e2", at: 2_000, author: "You", authorKind: "you" }),
];

describe("viewedFromHistory", () => {
  test("stores the newest event overall and the newest event by someone else", () => {
    expect(viewedFromHistory(botThenYou)).toEqual({
      last: { id: "e2", at: 2_000 },
      others: { id: "e1", at: 1_000 },
    });
  });

  test("history written only by Seth leaves the others mark empty", () => {
    const mine = [entry({ id: "e1", author: "You", authorKind: "you" })];
    expect(viewedFromHistory(mine).others).toEqual({ id: null, at: null });
  });

  test("empty history stores empty marks", () => {
    expect(viewedFromHistory([])).toEqual({
      last: { id: null, at: null },
      others: { id: null, at: null },
    });
  });
});

describe("a details load stores the latest event identity", () => {
  test("the fixture detail's newest events are kept per item and survive a reload", () => {
    const detail = parseItemDetail(JSON.stringify(detailFixture.itm_101));
    const storage = fakeStorage();
    const tracker = new UnseenTracker(storage);
    tracker.recordViewed(detail.id, viewedFromHistory(detail.history));
    expect(storage.data.get(LAST_VIEWED_KEY)).toContain('"itm_101"');
    // A fresh tracker over the same storage reads the same baseline back.
    const reloaded = new UnseenTracker(storage);
    expect(reloaded.viewed("itm_101")).toEqual({
      last: { id: "e6", at: 1799999760000 },
      others: { id: "e6", at: 1799999760000 },
    });
  });

  test("a malformed stored value reads as no baseline", () => {
    const storage = fakeStorage();
    storage.setItem(LAST_VIEWED_KEY, "not json");
    const tracker = new UnseenTracker(storage);
    expect(tracker.viewed("itm_101")).toBeUndefined();
    expect(tracker.hasUnseen({ id: "itm_101", changedAt: 9_999 })).toBe(false);
  });
});

describe("hasUnseen", () => {
  const viewed = () => {
    const storage = fakeStorage();
    const tracker = new UnseenTracker(storage);
    tracker.recordViewed("itm_1", {
      last: { id: "e2", at: 2_000 },
      others: { id: "e1", at: 1_000 },
    });
    return tracker;
  };

  test("a never-opened card shows no dot, even with a brand-new event", () => {
    const tracker = new UnseenTracker(fakeStorage());
    expect(tracker.hasUnseen({ id: "itm_1", changedAt: 9_999, othersLastEventId: "e9" })).toBe(
      false,
    );
  });

  test("a later payload with a newer event from someone else dots the card", () => {
    const tracker = viewed();
    expect(tracker.hasUnseen({ id: "itm_1", changedAt: 3_000, othersLastEventId: "e3" })).toBe(
      true,
    );
  });

  test("a newer event authored by Seth does not dot the card", () => {
    const tracker = viewed();
    // Seth's own newest event advances the activity time and the last event id,
    // but the newest by-someone-else event id is unchanged.
    expect(
      tracker.hasUnseen({
        id: "itm_1",
        changedAt: 3_000,
        lastEventId: "e3",
        othersLastEventId: "e1",
      }),
    ).toBe(false);
  });

  test("without event ids, a newer activity time than the stored newest dots the card", () => {
    const tracker = viewed();
    expect(tracker.hasUnseen({ id: "itm_1", changedAt: 3_000 })).toBe(true);
    expect(tracker.hasUnseen({ id: "itm_1", changedAt: 2_000 })).toBe(true);
  });

  test("list refresh alone never clears an existing dot", () => {
    const tracker = viewed();
    const newer = { id: "itm_1", changedAt: 3_000, othersLastEventId: "e3" };
    expect(tracker.hasUnseen(newer)).toBe(true);
    // Same payload again.
    expect(tracker.hasUnseen(newer)).toBe(true);
    // Older-or-equal newest event (deleted or superseded): the dot stays.
    expect(tracker.hasUnseen({ id: "itm_1", changedAt: 2_000, othersLastEventId: "e1" })).toBe(
      true,
    );
  });

  test("opening the details again clears the dot on the next look", () => {
    const tracker = viewed();
    expect(tracker.hasUnseen({ id: "itm_1", changedAt: 3_000, othersLastEventId: "e3" })).toBe(
      true,
    );
    tracker.recordViewed("itm_1", {
      last: { id: "e3", at: 3_000 },
      others: { id: "e3", at: 3_000 },
    });
    expect(tracker.hasUnseen({ id: "itm_1", changedAt: 3_000, othersLastEventId: "e3" })).toBe(
      false,
    );
  });

  test("an equal activity time does not dot the card", () => {
    const tracker = viewed();
    expect(tracker.hasUnseen({ id: "itm_1", changedAt: 2_000 })).toBe(false);
  });
});

describe("list payload event ids", () => {
  const page = (item: Record<string, unknown>) =>
    parsePage(JSON.stringify({ ok: true, result: { items: [item] } })).items[0];

  test("reads last and others event ids when the reply carries them", () => {
    const item = page({
      uid: "itm_1",
      status: "planned",
      lastEventId: "e3",
      othersLastEventId: "e3",
    });
    expect(item?.lastEventId).toBe("e3");
    expect(item?.othersLastEventId).toBe("e3");
  });

  test("carries no event id keys when the reply has none", () => {
    const item = page({ uid: "itm_1", status: "planned" });
    expect(item).not.toHaveProperty("lastEventId");
    expect(item).not.toHaveProperty("othersLastEventId");
  });
});
