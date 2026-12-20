import { describe, expect, test } from "bun:test";
import detailFixture from "../fixtures/item-detail.json";
import {
  automationWakeAt,
  buildBoard,
  type Item,
  NO_ACTIVE_WAIT_LABEL,
  NO_DEADLINE_LABEL,
  nextWakeAt,
  parsePage,
  parseWait,
  untilLabel,
  type WaitSummary,
  waitState,
} from "../src/board";
import { parseItemDetail, readDetailFixture } from "../src/detail";
import { readFixture } from "../src/fixture";

const automation = (over: Partial<WaitSummary["automations"][number]> = {}) => ({
  id: "atm_1",
  name: "Check back",
  active: true,
  wakesAt: 5_000_000,
  ...over,
});

const wait = (over: Partial<WaitSummary> = {}): WaitSummary => ({
  text: "Waiting for the review.",
  startedAt: 1_000_000,
  automations: [automation()],
  ...over,
});

const pageItem = (extra: Record<string, unknown>) =>
  parsePage(
    JSON.stringify({
      ok: true,
      result: {
        items: [
          {
            uid: "itm_w",
            number: 9,
            owner: { botId: "bot_1", name: "nova" },
            title: "Waiting thing",
            status: "waiting",
            links: [],
            updatedAt: 2_000_000,
            ...extra,
          },
        ],
      },
    }),
  ).items[0] as Item;

describe("parseWait", () => {
  test("reads the note, start time, and linked automations from a list reply", () => {
    const item = pageItem({
      wait: { text: "Waiting for the review.", at: 1_500_000 },
      links: [
        { kind: "pr", ref: "pr:acme/web#12", pr: { number: 12, url: "https://example.com/12" } },
        {
          kind: "automation",
          ref: "atm_9",
          name: "Check back daily",
          active: true,
          wakesAt: 9_000_000,
        },
        { kind: "automation", ref: "automation:atm_10", name: null, active: false },
      ],
    });
    expect(item.wait).toEqual({
      text: "Waiting for the review.",
      startedAt: 1_500_000,
      automations: [
        { id: "atm_9", name: "Check back daily", active: true, wakesAt: 9_000_000 },
        { id: "atm_10", name: null, active: false, wakesAt: null },
      ],
    });
  });

  test("a missing or null wait with no automation links reads as no wait", () => {
    expect(pageItem({}).wait).toBeNull();
    expect(pageItem({ wait: null }).wait).toBeNull();
    expect(parseWait(null, [])).toBeNull();
    expect(parseWait(undefined, undefined)).toBeNull();
  });

  test("malformed wait fields degrade to missing pieces, never errors", () => {
    expect(pageItem({ wait: "soon" }).wait).toBeNull();
    expect(pageItem({ wait: { text: "", at: "later" } }).wait).toBeNull();
    expect(parseWait({ text: 42, at: -5 }, "junk")).toBeNull();
    const item = pageItem({
      wait: { text: "Still waiting.", at: "later" },
      links: [{ kind: "automation", ref: "atm_2", active: "yes", wakesAt: -1 }],
    });
    expect(item.wait).toEqual({
      text: "Still waiting.",
      startedAt: null,
      automations: [{ id: "atm_2", name: null, active: null, wakesAt: null }],
    });
  });

  test("a link with no usable id is dropped entirely, ghost row and all", () => {
    expect(parseWait(null, [{ kind: "automation" }])).toBeNull();
    expect(
      parseWait(null, [
        { kind: "automation", ref: "", name: "Ghost", active: true, wakesAt: 9_000_000 },
      ]),
    ).toBeNull();
    expect(
      parseWait(null, [
        { kind: "automation", ref: "not usable", name: "Ghost", active: true, wakesAt: 9_000_000 },
      ]),
    ).toBeNull();
    expect(
      parseWait({ text: "Waiting.", at: 1 }, [
        { kind: "automation", name: "Ghost", active: true, wakesAt: 9_000_000 },
      ]),
    ).toEqual({ text: "Waiting.", startedAt: 1, automations: [] });
    // An explicit id field counts the same way the detail panel reads it.
    expect(
      parseWait({ text: "Waiting.", at: 1 }, [
        { kind: "automation", id: "atm_8", name: "By id", active: true, wakesAt: 9_000_000 },
      ])?.automations,
    ).toEqual([{ id: "atm_8", name: "By id", active: true, wakesAt: 9_000_000 }]);
  });

  test("a non-boolean active value never counts as a wake", () => {
    const withText = parseWait({ text: "Waiting.", at: 1 }, [
      { kind: "automation", ref: "atm_7", name: "N", active: "yes", wakesAt: 9_000_000 },
    ]);
    expect(withText?.automations[0]?.active).toBeNull();
    expect(waitState(withText)).toBe("no_deadline");
    expect(nextWakeAt(withText)).toBeNull();
    const noText = parseWait(null, [
      { kind: "automation", ref: "atm_7", active: 1, wakesAt: 9_000_000 },
    ]);
    expect(waitState(noText)).toBe("no_active_wait");
    expect(
      automationWakeAt({ id: "atm_7", name: null, active: null, wakesAt: 9_000_000 }),
    ).toBeNull();
  });

  test("a wait note with no start still parses, and automations survive a missing wait", () => {
    expect(parseWait({ text: "Waiting.", at: null }, [])).toEqual({
      text: "Waiting.",
      startedAt: null,
      automations: [],
    });
    expect(
      parseWait(null, [{ kind: "automation", ref: "atm_3", name: "N", active: true, wakesAt: 7 }]),
    ).toEqual({
      text: null,
      startedAt: null,
      automations: [{ id: "atm_3", name: "N", active: true, wakesAt: 7 }],
    });
  });
});

describe("wait states stay distinct", () => {
  test("a known next wake is its own state", () => {
    expect(waitState(wait())).toBe("known_wake");
    expect(nextWakeAt(wait())).toBe(5_000_000);
  });

  test("an active wait with no known wake is the no-deadline state", () => {
    expect(waitState(wait({ automations: [] }))).toBe("no_deadline");
    expect(waitState(wait({ automations: [automation({ wakesAt: null })] }))).toBe("no_deadline");
    expect(waitState(wait({ automations: [automation({ active: false })] }))).toBe("no_deadline");
  });

  test("no active wait linked is its own state, with the exact phrase", () => {
    expect(NO_ACTIVE_WAIT_LABEL).toBe("No active wait linked");
    expect(NO_DEADLINE_LABEL).not.toBe(NO_ACTIVE_WAIT_LABEL);
    expect(waitState(null)).toBe("no_active_wait");
    expect(waitState(wait({ text: null, startedAt: null }))).toBe("no_active_wait");
    expect(waitState({ text: null, startedAt: null, automations: [automation()] })).toBe(
      "no_active_wait",
    );
  });

  test("the next wake is the earliest known wake among active automations", () => {
    const summary = wait({
      automations: [
        automation({ id: "a", wakesAt: 9_000_000 }),
        automation({ id: "b", wakesAt: 4_000_000 }),
        automation({ id: "c", active: false, wakesAt: 1_000_000 }),
      ],
    });
    expect(nextWakeAt(summary)).toBe(4_000_000);
    expect(nextWakeAt(null)).toBeNull();
  });
});

describe("untilLabel", () => {
  const now = 1_000_000_000;
  test.each([
    [now + 3_000, "in a few seconds"],
    [now + 30_000, "in 30s"],
    [now + 5 * 60_000, "in 5m"],
    [now + 3 * 3_600_000, "in 3h"],
    [now + 2 * 86_400_000, "in 2d"],
    [now - 5 * 60_000, "5m ago"],
  ])("%p from now reads as %p", (at, expected) => {
    expect(untilLabel(at as number, now)).toBe(expected);
  });
});

describe("wait display never moves cards", () => {
  const base = (over: Partial<Item>): Item => ({
    id: "itm",
    number: 1,
    title: "Waiting thing",
    status: "waiting",
    owner: "nova",
    assignee: null,
    doneMeans: null,
    description: null,
    snoozedUntil: null,
    changedAt: 1_000_000,
    closedAt: null,
    pr: null,
    questions: [],
    wait: null,
    workers: null,
    ...over,
    assigneeKind: over.assigneeKind ?? null,
    createdAt: over.createdAt ?? 0,
  });

  test("counts and column membership are the same with or without wait data", () => {
    const items = [
      base({ id: "known", wait: wait() }),
      base({ id: "open", wait: wait({ automations: [] }) }),
      base({ id: "none" }),
      base({ id: "bare", status: "in_progress" }),
    ];
    const board = buildBoard(items, { now: 2_000_000 });
    const waiting = board.columns.find((c) => c.key === "waiting");
    expect(waiting?.items.map((i) => i.id).sort()).toEqual(["known", "none", "open"]);
    expect(board.columns.find((c) => c.key === "in_progress")?.items.map((i) => i.id)).toEqual([
      "bare",
    ]);
  });
});

const envelope = (item: Record<string, unknown>, events?: unknown) =>
  JSON.stringify({
    ok: true,
    result: {
      item: { uid: "itm_w9", status: "waiting", ...item },
      ...(events === undefined ? {} : { events }),
    },
  });

describe("detail waits and ended waits", () => {
  test("the detail carries the wait note, start, and linked automations", () => {
    const item = parseItemDetail(
      envelope({
        wait: { text: "Waiting for CI.", at: 1_200_000 },
        links: [
          {
            kind: "automation",
            ref: "atm_5",
            name: "CI check-back",
            active: true,
            wakesAt: 8_000_000,
          },
        ],
      }),
    );
    expect(item.wait).toEqual({
      text: "Waiting for CI.",
      startedAt: 1_200_000,
      automations: [{ id: "atm_5", name: "CI check-back", active: true, wakesAt: 8_000_000 }],
    });
    expect(item.wait && waitState(item.wait)).toBe("known_wake");
  });

  const ended = (data: Record<string, unknown>) =>
    parseItemDetail(
      envelope({}, [
        {
          id: "w1",
          kind: "wait_ended",
          actor: { kind: "orca", why: "wait" },
          data,
          at: 3_000_000,
        },
      ]),
    ).history[0]?.text;

  test("wait-ended history says how the wait ended, in plain words", () => {
    expect(
      ended({ id: "a", name: "Daily check", ending: { kind: "deadline", at: 3_000_000 } }),
    ).toBe("Wait ended: Daily check ran");
    expect(
      ended({
        id: "a",
        name: "Webhook watch",
        ending: { kind: "event", at: 3_000_000, event: { source: "webhook", event: "push" } },
      }),
    ).toBe("Wait ended by an event: Webhook watch");
    expect(
      ended({
        id: "a",
        ending: { kind: "event", at: 3_000_000, event: { source: "webhook", event: "push" } },
      }),
    ).toBe("Wait ended by an event (webhook push)");
    expect(ended({ id: "a", name: "Old check", ending: { kind: "expired", at: 3_000_000 } })).toBe(
      "Wait ended without a wake: Old check",
    );
    expect(
      ended({ id: "a", name: "Old check", ending: { kind: "cancelled", at: 3_000_000 } }),
    ).toBe("Wait cancelled: Old check");
    expect(ended({ id: "a", name: "Old check" })).toBe("Wait ended: Old check");
    expect(ended({})).toBe("Wait ended");
  });
});

describe("fixtures cover each wait state", () => {
  test("the fake items include a known wake, a no-deadline wait, and no active wait linked", async () => {
    const text = await Bun.file(new URL("../fixtures/items.json", import.meta.url)).text();
    const { items } = readFixture(text, Date.now());
    const waiting = items.filter((item) => item.status === "waiting");
    const states = new Map(waiting.map((item) => [item.id, waitState(item.wait)]));
    expect(states.get("itm_205")).toBe("known_wake");
    expect(states.get("itm_206")).toBe("no_deadline");
    expect(states.get("itm_207")).toBe("no_active_wait");
    const known = waiting.find((item) => item.id === "itm_205");
    expect(known?.wait?.text).toContain("release notes review");
    expect(known?.wait?.automations[0]?.name).toBe("Changelog check-back");
    expect(nextWakeAt(known?.wait ?? null)).not.toBeNull();
  });

  test("a paused automation claims no next wake while an active one still does", () => {
    expect(automationWakeAt(automation({ active: false }))).toBeNull();
    expect(automationWakeAt(automation({ active: true }))).toBe(5_000_000);
    expect(automationWakeAt(automation({ active: true, wakesAt: null }))).toBeNull();
  });

  test("the fake detail's wait times move with its other times, and its history ends a wait", () => {
    const text = JSON.stringify(detailFixture);
    const item = readDetailFixture(text, "itm_205", 1_799_992_000_000 + 60_000);
    expect(item.wait?.startedAt).toBe(1_799_992_000_000 + 60_000);
    expect(item.wait?.automations[0]?.wakesAt).toBe(1_800_080_000_000 + 60_000);
    const paused = item.wait?.automations[1];
    expect(paused?.active).toBe(false);
    expect(paused && automationWakeAt(paused)).toBeNull();
    expect(item.history.some((entry) => entry.kind === "wait_ended")).toBe(true);
    expect(item.history.find((entry) => entry.kind === "wait_ended")?.text).toBe(
      "Wait ended: Changelog check-back ran",
    );
  });
});
