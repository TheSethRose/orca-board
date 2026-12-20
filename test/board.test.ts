import { describe, expect, test } from "bun:test";
import {
  buildBoard,
  captureDoneClear,
  cardNumberLabel,
  columnFor,
  type DoneClearState,
  type Item,
  itemLabel,
  mergePages,
  ParseError,
  parseBotList,
  parseDoneClear,
  parsePage,
  relativeTime,
} from "../src/board";

const rawItem = {
  uid: "itm_a1",
  number: 1,
  owner: { botId: "bot_1", name: "atlas" },
  assignee: { kind: "bot", botId: "bot_1", name: "atlas" },
  title: "Fix login redirect",
  doneMeans: "Login returns to the page you came from.",
  status: "in_progress",
  links: [
    {
      kind: "pr",
      ref: "pr:acme/web#12",
      pr: { number: 12, url: "https://github.com/acme/web/pull/12", state: "open" },
    },
  ],
  updatedAt: 1_000,
  lastActivityAt: 2_000,
};

describe("item dates", () => {
  const changedAt = (dates: object) =>
    parsePage(JSON.stringify({ ok: true, result: { items: [{ ...rawItem, ...dates }] } })).items[0]
      ?.changedAt;

  test.each([
    ["negative", -5],
    ["zero", 0],
    ["past the max date", 9e15],
    ["not a number", "2026-01-01"],
  ])("skips a %s lastActivityAt and uses updatedAt", (_, bad) => {
    expect(changedAt({ lastActivityAt: bad, updatedAt: 1_000 })).toBe(1_000);
  });

  const closedAt = (dates: object) =>
    parsePage(JSON.stringify({ ok: true, result: { items: [{ ...rawItem, ...dates }] } })).items[0]
      ?.closedAt;

  test("reads the finish time from closedAt", () => {
    expect(closedAt({ closedAt: 1_500 })).toBe(1_500);
  });

  test.each([
    ["missing", undefined],
    ["null", null],
    ["negative", -5],
    ["not a number", "2026-01-01"],
  ])("a %s closedAt reads as no finish time", (_, bad) => {
    expect(closedAt({ closedAt: bad })).toBeNull();
  });

  test("falls back to createdAt when the newer dates are bad", () => {
    expect(changedAt({ lastActivityAt: -1, updatedAt: 9e15, createdAt: 500 })).toBe(500);
  });
});

describe("item numbers", () => {
  const numberOf = (value: unknown) =>
    parsePage(JSON.stringify({ ok: true, result: { items: [{ ...rawItem, number: value }] } }))
      .items[0]?.number;

  test("reads the number from the CLI item", () => {
    expect(numberOf(16)).toBe(16);
  });

  test.each([
    ["missing", undefined],
    ["null", null],
    ["not a number", "16"],
    ["zero", 0],
    ["negative", -3],
    ["not a whole number", 1.5],
  ])("a %s number reads as no number", (_, bad) => {
    expect(numberOf(bad)).toBeNull();
  });
});

describe("itemLabel", () => {
  test("joins the owning bot's name and the number", () => {
    expect(itemLabel({ owner: "Eng-Lead", number: 16 })).toBe("Eng-Lead #16");
  });

  test("is null when the item has no number", () => {
    expect(itemLabel({ owner: "atlas", number: null })).toBeNull();
  });
});

describe("cardNumberLabel", () => {
  test("shows just the number, like #101", () => {
    expect(cardNumberLabel({ number: 101 })).toBe("#101");
  });

  test("is null when the item has no number", () => {
    expect(cardNumberLabel({ number: null })).toBeNull();
  });
});

describe("copied item ID", () => {
  test("copies the full ID, like atlas #101, while the card shows just #101", () => {
    expect(itemLabel({ owner: "atlas", number: 101 })).toBe("atlas #101");
    expect(cardNumberLabel({ number: 101 })).toBe("#101");
  });

  test("has nothing to copy when the item has no number", () => {
    expect(itemLabel({ owner: "atlas", number: null })).toBeNull();
    expect(cardNumberLabel({ number: null })).toBeNull();
  });
});

describe("parsePage", () => {
  test("counts rows it cannot read", () => {
    const items = [rawItem, null, "junk", { uid: "x" }, { status: "done" }];
    const page = parsePage(JSON.stringify({ ok: true, result: { items } }));
    expect(page.items.map((i) => i.id)).toEqual(["itm_a1"]);
    expect(page.skipped).toBe(4);
  });

  test("reads items and the next cursor from a CLI page", () => {
    const page = parsePage(
      JSON.stringify({
        ok: true,
        result: { botName: "atlas", items: [rawItem], nextCursor: "c2", skipped: 0 },
      }),
    );
    expect(page.nextCursor).toBe("c2");
    expect(page.items).toEqual([
      {
        id: "itm_a1",
        number: 1,
        title: "Fix login redirect",
        status: "in_progress",
        owner: "atlas",
        assignee: null,
        assigneeKind: null,
        doneMeans: "Login returns to the page you came from.",
        description: null,
        snoozedUntil: null,
        changedAt: 2_000,
        lastActivityAt: 2_000,
        createdAt: 0,
        closedAt: null,
        pr: { number: 12, url: "https://github.com/acme/web/pull/12", state: "open" },
        prs: [{ number: 12, url: "https://github.com/acme/web/pull/12", state: "open" }],
        questions: [],
        wait: null,
        // In progress with the owner bot itself assigned and no dispatch link: self work.
        workers: [
          {
            dispatchId: null,
            agent: null,
            title: null,
            state: "self",
            stateLabel: "Self work",
            note: null,
            noteAt: null,
            reportSubject: null,
            reportBody: null,
            reason: null,
            startedAt: null,
            settledAt: null,
            pr: null,
          },
        ],
      },
    ]);
  });
});

describe("parsePage edge cases", () => {
  test("fills defaults for missing optional fields", () => {
    const page = parsePage(
      JSON.stringify({ ok: true, result: { items: [{ uid: "itm_b", status: "planned" }] } }),
    );
    expect(page.nextCursor).toBeNull();
    expect(page.items).toEqual([
      {
        id: "itm_b",
        number: null,
        title: "Untitled",
        status: "planned",
        owner: "unknown",
        assignee: null,
        assigneeKind: null,
        doneMeans: null,
        description: null,
        snoozedUntil: null,
        changedAt: 0,
        lastActivityAt: null,
        createdAt: 0,
        closedAt: null,
        pr: null,
        questions: [],
        wait: null,
        workers: null,
      },
    ]);
  });

  test("skips items with no id or an unknown status", () => {
    const page = parsePage(
      JSON.stringify({
        ok: true,
        result: { items: [{ status: "done" }, { uid: "x", status: "mystery" }, null, "nope"] },
      }),
    );
    expect(page.items).toEqual([]);
  });

  test("accepts dashed status names and shows an owner-held item as You", () => {
    const page = parsePage(
      JSON.stringify({
        ok: true,
        result: {
          items: [
            {
              uid: "itm_c",
              status: "needs-you",
              owner: { name: "atlas" },
              assignee: { kind: "owner" },
            },
          ],
        },
      }),
    );
    expect(page.items[0]?.status).toBe("needs_you");
    expect(page.items[0]?.assignee).toBe("You");
  });

  test("throws a ParseError on bad JSON", () => {
    expect(() => parsePage("not json {")).toThrow(ParseError);
  });

  test("throws the CLI's own message when ok is false", () => {
    const stdout = JSON.stringify({ ok: false, error: { code: "x", message: "Bot not found." } });
    expect(() => parsePage(stdout)).toThrow("Bot not found.");
  });

  test.each([
    ["ok missing", { result: { items: [] } }],
    ["result missing", { ok: true }],
    ["result not an object", { ok: true, result: [] }],
    ["items missing", { ok: true, result: { nextCursor: null } }],
    ["items not a list", { ok: true, result: { items: { uid: "itm_x" } } }],
  ])("rejects a success envelope with %s", (_, body) => {
    expect(() => parsePage(JSON.stringify(body))).toThrow(ParseError);
  });

  test.each([
    ["a number", 7],
    ["an empty string", ""],
    ["an object", { next: "c2" }],
  ])("rejects a next cursor that is %s", (_, nextCursor) => {
    const stdout = JSON.stringify({ ok: true, result: { items: [], nextCursor } });
    expect(() => parsePage(stdout)).toThrow(/cursor/);
  });

  test("treats a null or missing next cursor as the last page", () => {
    const last = (result: object) => parsePage(JSON.stringify({ ok: true, result })).nextCursor;
    expect(last({ items: [], nextCursor: null })).toBeNull();
    expect(last({ items: [] })).toBeNull();
  });
});

describe("parseBotList", () => {
  test("reads bot names", () => {
    const stdout = JSON.stringify({
      ok: true,
      result: { bots: [{ name: "atlas" }, { name: "nova" }] },
    });
    expect(parseBotList(stdout)).toEqual(["atlas", "nova"]);
  });

  test.each([
    ["ok missing", { result: { bots: [] } }],
    ["result missing", { ok: true }],
    ["bots missing", { ok: true, result: {} }],
    ["bots not a list", { ok: true, result: { bots: "atlas" } }],
    ["a bot with no name", { ok: true, result: { bots: [{ name: "atlas" }, { id: "bot_2" }] } }],
  ])("rejects a success envelope with %s", (_, body) => {
    expect(() => parseBotList(JSON.stringify(body))).toThrow(ParseError);
  });
});

const item = (over: Partial<Item>): Item => ({
  id: "itm",
  number: null,
  title: "Write release notes",
  status: "in_progress",
  owner: "atlas",
  assignee: null,
  doneMeans: null,
  changedAt: 0,
  closedAt: null,
  pr: null,
  questions: [],
  workers: null,
  ...over,
  description: over.description ?? null,
  snoozedUntil: over.snoozedUntil ?? null,
  wait: over.wait ?? null,
  assigneeKind: over.assigneeKind ?? null,
  createdAt: over.createdAt ?? 0,
});

describe("mergePages", () => {
  test("joins pages in order and drops repeated ids", () => {
    const merged = mergePages([
      { items: [item({ id: "a" }), item({ id: "b" })], nextCursor: "c2", skipped: 0 },
      { items: [item({ id: "b" }), item({ id: "c" })], nextCursor: null, skipped: 0 },
    ]);
    expect(merged.map((i) => i.id)).toEqual(["a", "b", "c"]);
  });
});

describe("columnFor", () => {
  test("maps each status to its column and hides canceled", () => {
    expect(columnFor("needs_you")).toBe("needs_you");
    expect(columnFor("in_progress")).toBe("in_progress");
    expect(columnFor("waiting")).toBe("waiting");
    expect(columnFor("planned")).toBe("planned");
    expect(columnFor("done")).toBe("done");
    expect(columnFor("canceled")).toBeNull();
  });
});

describe("buildBoard", () => {
  const DAY = 86_400_000;
  const now = 100 * DAY;

  test("returns the five columns in board order", () => {
    expect(buildBoard([], { now }).columns.map((c) => c.title)).toEqual([
      "Needs you",
      "In progress",
      "Waiting",
      "Planned",
      "Done",
    ]);
  });

  test("keeps Done items changed in the last 24 hours only", () => {
    const HOUR = 3_600_000;
    const board = buildBoard(
      [
        item({ id: "fresh", status: "done", changedAt: now - 2 * HOUR }),
        item({ id: "edge", status: "done", changedAt: now - 24 * HOUR }),
        item({ id: "just-over", status: "done", changedAt: now - 24 * HOUR - 1 }),
        item({ id: "two-days", status: "done", changedAt: now - 2 * DAY }),
        item({ id: "old-open", status: "planned", changedAt: now - 30 * DAY }),
      ],
      { now },
    );
    const ids = (key: string) => board.columns.find((c) => c.key === key)?.items.map((i) => i.id);
    expect(ids("done")).toEqual(["fresh", "edge"]);
    expect(ids("planned")).toEqual(["old-open"]);
  });

  test("uses the finish time, not later activity, for the Done cutoff", () => {
    const HOUR = 3_600_000;
    const board = buildBoard(
      [
        item({ id: "old-finish", status: "done", closedAt: now - 3 * DAY, changedAt: now - HOUR }),
        item({ id: "new-finish", status: "done", closedAt: now - 2 * HOUR, changedAt: now - HOUR }),
        item({ id: "no-finish", status: "done", closedAt: null, changedAt: now - HOUR }),
        item({ id: "no-finish-old", status: "done", closedAt: null, changedAt: now - 2 * DAY }),
      ],
      { now },
    );
    expect(board.columns.find((c) => c.key === "done")?.items.map((i) => i.id)).toEqual([
      "new-finish",
      "no-finish",
    ]);
  });

  test("hides Done cards finished at or before the clear time", () => {
    const HOUR = 3_600_000;
    const at = now - 2 * HOUR;
    const board = buildBoard(
      [
        item({ id: "before", status: "done", closedAt: at - 1, changedAt: now - HOUR }),
        item({ id: "at", status: "done", closedAt: at, changedAt: now - HOUR }),
        item({ id: "after", status: "done", closedAt: at + 1, changedAt: now - HOUR }),
        item({ id: "no-finish-at", status: "done", closedAt: null, changedAt: at }),
        item({ id: "no-finish-after", status: "done", closedAt: null, changedAt: at + 1 }),
        item({ id: "open-old", status: "planned", closedAt: at - 1, changedAt: now - 2 * DAY }),
      ],
      { now, doneClear: { at, ids: [] } },
    );
    expect(board.columns.find((c) => c.key === "done")?.items.map((i) => i.id)).toEqual([
      "after",
      "no-finish-after",
    ]);
    expect(board.columns.find((c) => c.key === "planned")?.items.map((i) => i.id)).toEqual([
      "open-old",
    ]);
  });

  test("hides stored-id Done cards whatever their times say", () => {
    const HOUR = 3_600_000;
    const at = now - 2 * HOUR;
    const board = buildBoard(
      [
        // Shown at click time, then skewed or touched later: the stored id still hides it.
        item({ id: "shown", status: "done", closedAt: at + HOUR, changedAt: at + HOUR }),
        item({ id: "no-finish-shown", status: "done", closedAt: null, changedAt: at + HOUR }),
        item({ id: "newer", status: "done", closedAt: at + HOUR, changedAt: at + HOUR }),
        item({ id: "still-open", status: "planned", closedAt: at + HOUR, changedAt: at + HOUR }),
      ],
      { now, doneClear: { at, ids: ["shown", "no-finish-shown"] } },
    );
    expect(board.columns.find((c) => c.key === "done")?.items.map((i) => i.id)).toEqual(["newer"]);
    expect(board.columns.find((c) => c.key === "planned")?.items.map((i) => i.id)).toEqual([
      "still-open",
    ]);
  });

  test("the clear time and the 24-hour rule both hide Done cards", () => {
    const HOUR = 3_600_000;
    const board = buildBoard(
      [
        item({ id: "fresh", status: "done", closedAt: now - HOUR, changedAt: now - HOUR }),
        item({
          id: "after-clear-but-old",
          status: "done",
          closedAt: now - 25 * HOUR,
          changedAt: now - HOUR,
        }),
      ],
      { now, doneClear: { at: now - 26 * HOUR, ids: [] } },
    );
    expect(board.columns.find((c) => c.key === "done")?.items.map((i) => i.id)).toEqual(["fresh"]);
  });

  test("a clear time far in the future is ignored entirely", () => {
    const HOUR = 3_600_000;
    const board = buildBoard(
      [
        item({ id: "fresh", status: "done", closedAt: now - HOUR, changedAt: now - HOUR }),
        item({ id: "old", status: "done", closedAt: now - 2 * DAY, changedAt: now - HOUR }),
      ],
      { now, doneClear: { at: now + 2 * HOUR, ids: ["fresh"] } },
    );
    expect(board.columns.find((c) => c.key === "done")?.items.map((i) => i.id)).toEqual(["fresh"]);
  });

  test("with no clear state stored, Done shows the usual 24-hour list", () => {
    const HOUR = 3_600_000;
    const items = [
      item({ id: "fresh", status: "done", closedAt: now - HOUR, changedAt: now - HOUR }),
      item({ id: "old", status: "done", closedAt: now - 2 * DAY, changedAt: now - HOUR }),
    ];
    for (const doneClear of [undefined, null]) {
      const board = buildBoard(items, { now, doneClear });
      expect(board.columns.find((c) => c.key === "done")?.items.map((i) => i.id)).toEqual([
        "fresh",
      ]);
    }
  });

  test("drops Done items dated in the future beyond a minute of clock skew", () => {
    const board = buildBoard(
      [
        item({ id: "skew", status: "done", changedAt: now + 30_000 }),
        item({ id: "future", status: "done", changedAt: now + 2 * 60_000 }),
      ],
      { now },
    );
    expect(board.columns.find((c) => c.key === "done")?.items.map((i) => i.id)).toEqual(["skew"]);
  });

  test("hides canceled items", () => {
    const board = buildBoard([item({ id: "gone", status: "canceled", changedAt: now })], { now });
    expect(board.columns.flatMap((c) => c.items)).toEqual([]);
  });

  test("sorts each column newest change first", () => {
    const board = buildBoard(
      [item({ id: "older", changedAt: now - 10 }), item({ id: "newer", changedAt: now - 1 })],
      { now },
    );
    expect(board.columns[1]?.items.map((i) => i.id)).toEqual(["newer", "older"]);
  });

  test("filters by the chosen bots and lists every bot for the picker", () => {
    const items = [
      item({ id: "a", owner: "atlas" }),
      item({ id: "b", owner: "nova" }),
      item({ id: "c", owner: "nova", status: "canceled" }),
      item({ id: "d", owner: "quill" }),
    ];
    const board = buildBoard(items, { now, bots: ["nova", "quill"] });
    expect(board.columns.flatMap((c) => c.items).map((i) => i.id)).toEqual(["b", "d"]);
    expect(board.bots).toEqual(["atlas", "nova", "quill"]);
  });

  test("an empty choice shows every bot", () => {
    const items = [item({ id: "a", owner: "atlas" }), item({ id: "b", owner: "nova" })];
    const board = buildBoard(items, { now, bots: [] });
    expect(board.columns.flatMap((c) => c.items).map((i) => i.id)).toEqual(["a", "b"]);
  });

  test("column counts follow the filter", () => {
    const items = [
      item({ id: "a", owner: "atlas", status: "waiting" }),
      item({ id: "b", owner: "nova", status: "waiting" }),
      item({ id: "c", owner: "nova", status: "done", changedAt: now - 1 }),
    ];
    const board = buildBoard(items, { now, bots: ["nova"] });
    const counts = Object.fromEntries(board.columns.map((c) => [c.key, c.items.length]));
    expect(counts).toEqual({ needs_you: 0, in_progress: 0, waiting: 1, planned: 0, done: 1 });
  });

  test("ignores chosen bots that no longer own items", () => {
    const items = [item({ id: "a", owner: "atlas" }), item({ id: "b", owner: "nova" })];
    const some = buildBoard(items, { now, bots: ["ghost", "nova"] });
    expect(some.columns.flatMap((c) => c.items).map((i) => i.id)).toEqual(["b"]);
    expect(some.selected).toEqual(["nova"]);
    const none = buildBoard(items, { now, bots: ["ghost"] });
    expect(none.columns.flatMap((c) => c.items).map((i) => i.id)).toEqual(["a", "b"]);
    expect(none.selected).toEqual([]);
  });
});

describe("parseDoneClear", () => {
  const now = 100 * 86_400_000;

  test("round-trips a stored clear state", () => {
    const stored = JSON.stringify({ at: now - 1_000, ids: ["a", "b"] });
    expect(parseDoneClear(stored, now)).toEqual({ at: now - 1_000, ids: ["a", "b"] });
    // And the parsed state filters the board the same way a fresh click would.
    const board = buildBoard(
      [
        item({ id: "a", status: "done", closedAt: now - 500, changedAt: now - 500 }),
        item({ id: "c", status: "done", closedAt: now - 500, changedAt: now - 500 }),
      ],
      { now, doneClear: parseDoneClear(stored, now) },
    );
    expect(board.columns.find((c) => c.key === "done")?.items.map((i) => i.id)).toEqual(["c"]);
  });

  test("the Clear click capture stores rendered ids, no prior state, across the 24-hour boundary", () => {
    const HOUR = 3_600_000;
    // The target was rendered in Done and crossed 24 hours before this click, so
    // recomputing the board at click time would miss it. There is no prior clear
    // state holding its id anywhere.
    const crossed = item({
      id: "crossed",
      status: "done",
      closedAt: now - 25 * HOUR,
      changedAt: now - 25 * HOUR,
    });
    let stored: DoneClearState | undefined;
    const state = captureDoneClear({
      at: now,
      renderedIds: ["crossed", "fresh-shown"],
      previous: null,
      store: (saved) => {
        stored = saved;
      },
    });
    // If capture stored nothing, `stored` stays undefined and this fails.
    expect(stored?.ids).toContain(crossed.id);
    expect(stored).toBe(state);
    expect(state).toEqual({ at: now, ids: ["crossed", "fresh-shown"] });
    // Later activity cannot bring it back: one second after the click, the close time
    // is cleared and the change time moves. Evaluated at that later moment, the time
    // cutoff (at `now`) and the 24-hour rule both let this card show, so only the
    // stored id can keep it hidden.
    const touched = { ...crossed, closedAt: null, changedAt: now + 1_000 };
    const board = buildBoard([touched], { now: now + 1_000, doneClear: stored });
    expect(board.columns.find((c) => c.key === "done")?.items).toEqual([]);
    // Control: same card, same moment, same clear time but no stored ids. It shows,
    // which proves the assertion above needs the captured id.
    const control = buildBoard([touched], {
      now: now + 1_000,
      doneClear: { at: now, ids: [] },
    });
    expect(control.columns.find((c) => c.key === "done")?.items.map((i) => i.id)).toEqual([
      "crossed",
    ]);
  });

  test("accepts a clear time within a minute in the future", () => {
    const stored = JSON.stringify({ at: now + 30_000, ids: [] });
    expect(parseDoneClear(stored, now)).toEqual({ at: now + 30_000, ids: [] });
  });

  test.each([
    ["nothing stored", null],
    ["empty", ""],
    ["not JSON", "not json"],
    ["a JSON array", "[]"],
    ["a JSON string", '"x"'],
    ["missing time", JSON.stringify({ ids: [] })],
    ["zero time", JSON.stringify({ at: 0, ids: [] })],
    ["negative time", JSON.stringify({ at: -5, ids: [] })],
    ["text time", JSON.stringify({ at: "soon", ids: [] })],
    ["far-future time", JSON.stringify({ at: now + 3_600_000, ids: [] })],
    ["missing ids", JSON.stringify({ at: now - 1_000 })],
    ["ids not a list", JSON.stringify({ at: now - 1_000, ids: "a" })],
    ["a non-text id", JSON.stringify({ at: now - 1_000, ids: ["a", 7] })],
    ["an empty id", JSON.stringify({ at: now - 1_000, ids: [""] })],
  ])("ignores stored clear state with %s", (_label, stored) => {
    expect(parseDoneClear(stored as string | null, now)).toBeNull();
  });
});

describe("relativeTime", () => {
  const now = 1_000_000_000;
  test.each([
    [now, "just now"],
    [now - 4_000, "just now"],
    [now - 12_000, "12s ago"],
    [now - 5 * 60_000, "5m ago"],
    [now - 3 * 3_600_000, "3h ago"],
    [now - 2 * 86_400_000, "2d ago"],
    [now + 60_000, "just now"],
  ])("%p reads as %p", (then, expected) => {
    expect(relativeTime(then, now)).toBe(expected);
  });
});
