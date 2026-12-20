import { describe, expect, test } from "bun:test";
import { type Item, parsePage, type WaitSummary, type WorkerSummary } from "../src/board";
import {
  DEFAULT_STALE_DAYS,
  parseStaleDays,
  parseStaleDaysInput,
  staleEntries,
} from "../src/stale";

const DAY = 24 * 60 * 60 * 1000;
const now = 100 * DAY;

const worker = (overrides: Partial<WorkerSummary> = {}): WorkerSummary => ({
  dispatchId: "ctx_1",
  agent: "opencode",
  title: "Do the work",
  state: "finished",
  stateLabel: "Finished",
  note: null,
  noteAt: null,
  reportSubject: null,
  reportBody: null,
  reason: null,
  startedAt: null,
  settledAt: null,
  pr: null,
  ...overrides,
});

const item = (overrides: Partial<Item> = {}): Item => ({
  id: "itm_old",
  number: 1,
  title: "Old open work",
  status: "in_progress",
  owner: "atlas",
  assignee: null,
  assigneeKind: null,
  doneMeans: null,
  description: null,
  snoozedUntil: null,
  // 30 days before `now`; stale at the default 7-day cut-off unless excluded.
  changedAt: now - 30 * DAY,
  createdAt: now - 40 * DAY,
  closedAt: null,
  pr: null,
  questions: [],
  wait: null,
  workers: null,
  ...overrides,
});

const activeWait: WaitSummary = {
  text: "Waiting on the deploy",
  startedAt: now - 20 * DAY,
  automations: [],
};

// A wait carrying only a linked automation: no note, no start, so the board's own
// waitState reading calls it no active wait at all.
const endedWait: WaitSummary = {
  text: null,
  startedAt: null,
  automations: [{ id: "auto_1", name: "Daily nudge", active: true, wakesAt: now - DAY }],
};

const ids = (entries: ReturnType<typeof staleEntries>) => entries.map((entry) => entry.item.id);

describe("stale cut-off boundary", () => {
  test("the default cut-off is 7 days", () => {
    expect(DEFAULT_STALE_DAYS).toBe(7);
  });

  test("last activity one millisecond older than the cut-off is stale", () => {
    const justStale = item({ id: "just_stale", changedAt: now - 7 * DAY - 1 });
    expect(ids(staleEntries([justStale], { now, days: 7 }))).toEqual(["just_stale"]);
  });

  test("last activity exactly at the cut-off is not stale", () => {
    const atCutoff = item({ id: "at_cutoff", changedAt: now - 7 * DAY });
    expect(staleEntries([atCutoff], { now, days: 7 })).toEqual([]);
  });

  test("last activity one second newer than the cut-off is not stale", () => {
    const justNewer = item({ id: "just_newer", changedAt: now - 7 * DAY + 1_000 });
    expect(staleEntries([justNewer], { now, days: 7 })).toEqual([]);
  });

  test("a future last activity time is not stale", () => {
    const future = item({ changedAt: now + DAY });
    expect(staleEntries([future], { now, days: 7 })).toEqual([]);
  });

  test("no usable activity time and no snooze return is no evidence of age", () => {
    expect(staleEntries([item({ changedAt: 0 })], { now, days: 7 })).toEqual([]);
  });
});

describe("stale snooze return as last movement", () => {
  test("a snooze that returned 2 days ago holds the card back, however old its last change", () => {
    const card = item({ changedAt: now - 30 * DAY, snoozedUntil: now - 2 * DAY });
    expect(staleEntries([card], { now, days: 7 })).toEqual([]);
  });

  test("a snooze that returned 10 days ago counts from the return and qualifies", () => {
    const card = item({ id: "returned", changedAt: now - 30 * DAY, snoozedUntil: now - 10 * DAY });
    const entries = staleEntries([card], { now, days: 7 });
    expect(ids(entries)).toEqual(["returned"]);
    expect(entries[0]?.snoozeReturnAt).toBe(now - 10 * DAY);
    expect(entries[0]?.snoozeReturnUsed).toBe(true);
    expect(entries[0]?.lastMovementAt).toBe(now - 10 * DAY);
    expect(entries[0]?.lastActivityAt).toBe(now - 30 * DAY);
  });

  test("a past snooze earlier than the last change does not move the evidence", () => {
    const recentChange = item({ changedAt: now - 2 * DAY, snoozedUntil: now - 20 * DAY });
    expect(staleEntries([recentChange], { now, days: 7 })).toEqual([]);

    const oldChange = item({
      id: "old_change",
      changedAt: now - 10 * DAY,
      snoozedUntil: now - 20 * DAY,
    });
    const entries = staleEntries([oldChange], { now, days: 7 });
    expect(ids(entries)).toEqual(["old_change"]);
    expect(entries[0]?.snoozeReturnUsed).toBe(false);
    expect(entries[0]?.lastMovementAt).toBe(now - 10 * DAY);
  });

  test("a past snooze alone can be the evidence when the change time is unusable", () => {
    const card = item({ id: "snooze_only", changedAt: 0, snoozedUntil: now - 10 * DAY });
    const entries = staleEntries([card], { now, days: 7 });
    expect(ids(entries)).toEqual(["snooze_only"]);
    expect(entries[0]?.snoozeReturnUsed).toBe(true);
    expect(entries[0]?.lastMovementAt).toBe(now - 10 * DAY);
  });

  test("a snooze returning in the future is a current snooze and excludes the card", () => {
    const card = item({ changedAt: now - 30 * DAY, snoozedUntil: now + DAY });
    expect(staleEntries([card], { now, days: 7 })).toEqual([]);
  });
});

describe("stale exclusions, each on its own", () => {
  const cases: [string, ReturnType<typeof item>][] = [
    ["a running worker", item({ workers: [worker({ state: "running", stateLabel: "Running" })] })],
    ["an active wait", item({ status: "waiting", wait: activeWait })],
    ["an open PR", item({ pr: { number: 12, url: "https://example.com/12", state: "open" } })],
    ["a draft PR", item({ pr: { number: 12, url: "https://example.com/12", state: "draft" } })],
    [
      "an open PR linked only through a worker",
      item({
        pr: null,
        workers: [worker({ pr: { number: 13, url: "https://example.com/13", state: "open" } })],
      }),
    ],
    [
      "a linked PR with no state carried",
      item({ pr: { number: 12, url: "https://example.com/12" } }),
    ],
    ["Needs you status", item({ status: "needs_you" })],
    ["a current snooze", item({ snoozedUntil: now + DAY })],
  ];
  for (const [label, card] of cases) {
    test(`${label} excludes an otherwise stale card`, () => {
      expect(staleEntries([card], { now, days: 7 })).toEqual([]);
    });
  }
});

describe("stale cards the exclusions do not touch", () => {
  const cases: [string, ReturnType<typeof item>][] = [
    ["a finished worker", item({ workers: [worker({ state: "finished" })] })],
    ["a failed worker", item({ workers: [worker({ state: "failed", stateLabel: "Failed" })] })],
    [
      "a worker whose state is unknown",
      item({ workers: [worker({ state: "unknown", stateLabel: "State unknown" })] }),
    ],
    [
      "self work by the owning bot",
      item({ workers: [worker({ state: "self", stateLabel: "Self work", dispatchId: null })] }),
    ],
    ["no ended wait at all", item({ status: "waiting", wait: null })],
    ["an ended wait (automation link only)", item({ status: "waiting", wait: endedWait })],
    ["a merged PR", item({ pr: { number: 12, url: "https://example.com/12", state: "merged" } })],
    ["a closed PR", item({ pr: { number: 12, url: "https://example.com/12", state: "closed" } })],
    [
      "a merged PR linked only through a worker",
      item({
        workers: [worker({ pr: { number: 13, url: "https://example.com/13", state: "merged" } })],
      }),
    ],
    ["no PR", item({ pr: null })],
    ["planned work", item({ status: "planned" })],
  ];
  for (const [label, card] of cases) {
    test(`${label} does not exclude`, () => {
      expect(ids(staleEntries([card], { now, days: 7 }))).toEqual([card.id]);
    });
  }

  test("done and canceled cards never qualify, however old", () => {
    expect(
      staleEntries([item({ status: "done", closedAt: now - 30 * DAY })], { now, days: 7 }),
    ).toEqual([]);
    expect(staleEntries([item({ status: "canceled" })], { now, days: 7 })).toEqual([]);
  });
});

describe("configurable stale day count", () => {
  test("the same card is stale at 7 days, not at 14, and stale at 3", () => {
    const card = item({ id: "ten_days", changedAt: now - 10 * DAY });
    expect(ids(staleEntries([card], { now, days: 7 }))).toEqual(["ten_days"]);
    expect(staleEntries([card], { now, days: 14 })).toEqual([]);
    expect(ids(staleEntries([card], { now, days: 3 }))).toEqual(["ten_days"]);
  });

  test("0 days disables the view: nothing surfaces, however old", () => {
    expect(staleEntries([item()], { now, days: 0 })).toEqual([]);
  });

  test("negative and non-finite day counts also disable the view", () => {
    expect(staleEntries([item()], { now, days: -1 })).toEqual([]);
    expect(staleEntries([item()], { now, days: Number.NaN })).toEqual([]);
  });

  test("parseStaleDays reads stored values and falls back to the default", () => {
    expect(parseStaleDays(null)).toBe(DEFAULT_STALE_DAYS);
    expect(parseStaleDays("")).toBe(DEFAULT_STALE_DAYS);
    expect(parseStaleDays("0")).toBe(0);
    expect(parseStaleDays("3")).toBe(3);
    expect(parseStaleDays(" 14 ")).toBe(14);
    expect(parseStaleDays("abc")).toBe(DEFAULT_STALE_DAYS);
    expect(parseStaleDays("-2")).toBe(DEFAULT_STALE_DAYS);
    expect(parseStaleDays("2.5")).toBe(DEFAULT_STALE_DAYS);
  });

  test("parseStaleDaysInput accepts whole days and rejects everything else", () => {
    expect(parseStaleDaysInput("0")).toBe(0);
    expect(parseStaleDaysInput("5")).toBe(5);
    expect(parseStaleDaysInput(" 9 ")).toBe(9);
    expect(parseStaleDaysInput("")).toBeNull();
    expect(parseStaleDaysInput("abc")).toBeNull();
    expect(parseStaleDaysInput("-1")).toBeNull();
    expect(parseStaleDaysInput("1.5")).toBeNull();
  });
});

describe("stale order", () => {
  test("most stale first, and a repeated id keeps its first copy", () => {
    const newest = item({ id: "newer", changedAt: now - 8 * DAY });
    const oldest = item({ id: "older", changedAt: now - 20 * DAY });
    const newestAgain = item({ id: "newer", changedAt: now - 90 * DAY });
    expect(ids(staleEntries([newest, oldest, newestAgain], { now, days: 7 }))).toEqual([
      "older",
      "newer",
    ]);
  });
});

describe("pull request state in the board load", () => {
  const pageWithPrState = (state: unknown) =>
    parsePage(
      JSON.stringify({
        ok: true,
        result: {
          items: [
            {
              uid: "itm_pr",
              number: 1,
              owner: { name: "atlas" },
              title: "Work with a PR",
              status: "in_progress",
              lastActivityAt: now - 30 * DAY,
              links: [
                {
                  kind: "pr",
                  ref: "pr:acme/web#12",
                  pr: {
                    number: 12,
                    url: "https://github.com/acme/web/pull/12",
                    ...(state === undefined ? {} : { state }),
                  },
                },
              ],
            },
          ],
        },
      }),
    ).items[0];

  test("the state word the list reply carries survives normalization", () => {
    expect(pageWithPrState("open")?.pr).toEqual({
      number: 12,
      url: "https://github.com/acme/web/pull/12",
      state: "open",
    });
    expect(pageWithPrState("draft")?.pr?.state).toBe("draft");
    expect(pageWithPrState("merged")?.pr?.state).toBe("merged");
  });

  test("a reply carrying no PR state keeps the stateless shape", () => {
    expect(pageWithPrState(undefined)?.pr).toEqual({
      number: 12,
      url: "https://github.com/acme/web/pull/12",
    });
  });

  test("the carried state decides the stale exclusion end to end", () => {
    const draft = pageWithPrState("draft");
    const merged = pageWithPrState("merged");
    expect(draft && staleEntries([draft], { now, days: 7 })).toEqual([]);
    expect(merged && ids(staleEntries([merged], { now, days: 7 }))).toEqual(["itm_pr"]);
  });
});
