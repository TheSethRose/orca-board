import { describe, expect, test } from "bun:test";
import {
  buildBoard,
  type Item,
  normalizeItem,
  parseDependsOn,
  rankPrefix,
  resolveDependencies,
  resolveDependencyChain,
} from "../src/board";
import { parseItemDetail, withDependencyChain } from "../src/detail";

const DAY = 86_400_000;
const now = 100 * DAY;
const HOUR = 3_600_000;

const dependsOn = (...refs: string[]) =>
  `Depends on: ${refs.map((ref) => `[${ref}](item:${ref.split("#")[1]})`).join(", ")}`;

const item = (over: Partial<Item>): Item => ({
  id: "itm",
  number: null,
  title: "Write release notes",
  status: "planned",
  owner: "Eng-Lead",
  assignee: null,
  doneMeans: null,
  changedAt: now - HOUR,
  closedAt: null,
  pr: null,
  question: null,
  ...over,
  description: over.description ?? null,
  snoozedUntil: over.snoozedUntil ?? null,
});

const plannedIds = (items: Item[], options: Parameters<typeof buildBoard>[1] = { now }) =>
  buildBoard(items, options)
    .columns.find((column) => column.key === "planned")
    ?.items.map((entry) => entry.id);

describe("parseDependsOn", () => {
  test("reads the exact Depends on line and ignores other lines", () => {
    const description = [
      "Some work.",
      "Depends on: [Eng-Lead #37](item:37), [Eng-Lead #38](item:38)",
      "See Eng-Lead #99 later.",
    ].join("\n");
    expect(parseDependsOn(description)).toEqual([
      { owner: "Eng-Lead", number: 37, label: "Eng-Lead #37" },
      { owner: "Eng-Lead", number: 38, label: "Eng-Lead #38" },
    ]);
  });

  test("reads nothing with no Depends on line", () => {
    expect(parseDependsOn(null)).toEqual([]);
    expect(parseDependsOn("Ready to go.")).toEqual([]);
    expect(parseDependsOn("We discussed Depends on: [Eng-Lead #37](item:37) yesterday.")).toEqual(
      [],
    );
  });

  test("drops repeated references on the line", () => {
    expect(parseDependsOn(dependsOn("Eng-Lead #37", "Eng-Lead #37"))).toEqual([
      { owner: "Eng-Lead", number: 37, label: "Eng-Lead #37" },
    ]);
  });
});

describe("list data", () => {
  test("normalizeItem carries description and snoozedUntil from the list reply", () => {
    const parsed = normalizeItem({
      uid: "itm_eng_38",
      number: 38,
      owner: { name: "Eng-Lead" },
      title: "2. Publish the report page",
      status: "planned",
      description: dependsOn("Eng-Lead #37"),
      snoozedUntil: now + HOUR,
    });
    expect(parsed?.description).toBe(dependsOn("Eng-Lead #37"));
    expect(parsed?.snoozedUntil).toBe(now + HOUR);
    expect(
      normalizeItem({ uid: "itm_x", number: 1, owner: { name: "atlas" }, status: "planned" }),
    ).toMatchObject({ description: null, snoozedUntil: null });
  });

  test("reads the rank prefix from a title", () => {
    expect(rankPrefix("7. Do the thing")).toBe(7);
    expect(rankPrefix("12) Do the thing")).toBe(12);
    expect(rankPrefix("Do the thing")).toBeNull();
  });
});

describe("dependency resolution", () => {
  test("no Depends on line means ready next", () => {
    const card = item({ id: "card", number: 40, title: "4. Announce" });
    const state = resolveDependencies([card], now).get("card");
    expect(state?.prerequisites).toEqual([]);
    expect(state?.blockedLabel).toBeNull();
    expect(state?.readyNext).toBe(true);
  });

  test("all prerequisites Done means ready next", () => {
    const done = item({
      id: "done37",
      number: 37,
      status: "done",
      title: "1. Build",
      closedAt: now - HOUR,
    });
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #37") });
    const state = resolveDependencies([done, card], now).get("card");
    expect(state?.prerequisites[0]).toMatchObject({ satisfied: true, status: "done" });
    expect(state?.blockedLabel).toBeNull();
    expect(state?.readyNext).toBe(true);
  });

  test("one Planned blocker blocks and names that blocker", () => {
    const blocker = item({ id: "b37", number: 37, title: "1. Build" });
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #37") });
    const state = resolveDependencies([blocker, card], now).get("card");
    expect(state?.blockedLabel).toBe("Blocked by Eng-Lead #37");
    expect(state?.blockedBy?.label).toBe("Eng-Lead #37");
    expect(state?.readyNext).toBe(false);
  });

  test("the label names the earliest blocker in recommended order", () => {
    const late = item({ id: "b38", number: 38, title: "9. Late" });
    const early = item({ id: "b37", number: 37, title: "1. Early" });
    const card = item({
      id: "card",
      number: 40,
      description: dependsOn("Eng-Lead #38", "Eng-Lead #37"),
    });
    const state = resolveDependencies([late, early, card], now).get("card");
    expect(state?.blockedLabel).toBe("Blocked by Eng-Lead #37");
  });

  test("a Done prerequisite outside the bot filter still satisfies", () => {
    const done = item({
      id: "done37",
      number: 37,
      owner: "atlas",
      status: "done",
      closedAt: now - HOUR,
    });
    const card = item({
      id: "card",
      number: 38,
      owner: "Eng-Lead",
      description: dependsOn("atlas #37"),
    });
    const board = buildBoard([done, card], { now, bots: ["Eng-Lead"] });
    expect(board.columns.find((c) => c.key === "done")?.items).toEqual([]);
    expect(board.dependencies.get("card")?.readyNext).toBe(true);
    expect(plannedIds([done, card], { now, bots: ["Eng-Lead"] })).toEqual(["card"]);
  });

  test("a Done prerequisite hidden by an old close time still satisfies", () => {
    const done = item({
      id: "done37",
      number: 37,
      status: "done",
      closedAt: now - 3 * DAY,
      changedAt: now - 3 * DAY,
    });
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #37") });
    const board = buildBoard([done, card], { now });
    expect(board.columns.find((c) => c.key === "done")?.items).toEqual([]);
    expect(board.dependencies.get("card")?.readyNext).toBe(true);
  });

  test("a Done prerequisite hidden by a Done clear still satisfies", () => {
    const done = item({
      id: "done37",
      number: 37,
      status: "done",
      closedAt: now - HOUR,
      changedAt: now - HOUR,
    });
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #37") });
    const board = buildBoard([done, card], {
      now,
      doneClear: { at: now - 2 * HOUR, ids: ["done37"] },
    });
    expect(board.columns.find((c) => c.key === "done")?.items).toEqual([]);
    expect(board.dependencies.get("card")?.readyNext).toBe(true);
  });

  test("a missing prerequisite is flagged in the chain and does not satisfy", () => {
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #99") });
    const state = resolveDependencyChain(card, [card], now);
    expect(state.prerequisites[0]).toMatchObject({
      label: "Eng-Lead #99",
      itemId: null,
      status: null,
      missing: true,
      satisfied: false,
    });
    expect(state.blockedLabel).toBe("Blocked by Eng-Lead #99");
    expect(state.readyNext).toBe(false);
  });

  test("a Canceled prerequisite does not satisfy", () => {
    const canceled = item({ id: "c37", number: 37, status: "canceled", title: "1. Build" });
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #37") });
    const state = resolveDependencies([canceled, card], now).get("card");
    expect(state?.prerequisites[0]).toMatchObject({
      status: "canceled",
      statusLabel: "Canceled",
      canceled: true,
      satisfied: false,
    });
    expect(state?.blockedLabel).toBe("Blocked by Eng-Lead #37");
  });

  test("a two-item loop is flagged and blocked", () => {
    const a = item({
      id: "a37",
      number: 37,
      title: "1. A",
      description: dependsOn("Eng-Lead #38"),
    });
    const b = item({
      id: "b38",
      number: 38,
      title: "2. B",
      description: dependsOn("Eng-Lead #37"),
    });
    const states = resolveDependencies([a, b], now);
    expect(states.get("a37")?.loop).toBe(true);
    expect(states.get("a37")?.readyNext).toBe(false);
    expect(states.get("a37")?.blockedLabel).toBe("Blocked by Eng-Lead #38");
    expect(states.get("b38")?.loop).toBe(true);
    expect(states.get("b38")?.readyNext).toBe(false);
  });

  test("a self-dependency is a flagged loop and blocked", () => {
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: dependsOn("Eng-Lead #38"),
    });
    const state = resolveDependencies([card], now).get("card");
    expect(state?.loop).toBe(true);
    expect(state?.readyNext).toBe(false);
    expect(state?.blockedLabel).toBe("Blocked by Eng-Lead #38");
  });
});

describe("Planned ordering", () => {
  test("Ready-next cards come first in recommended order, then blocked cards", () => {
    const readyLate = item({ id: "ready5", number: 50, title: "5. Ready late" });
    const readyEarly = item({ id: "ready3", number: 30, title: "3. Ready early" });
    const readyTie = item({ id: "ready3b", number: 31, title: "3. Ready early too" });
    const blocker = item({ id: "blocker", number: 37, title: "8. Blocker" });
    const blocked = item({
      id: "blocked1",
      number: 10,
      title: "1. Blocked first by rank",
      description: dependsOn("Eng-Lead #37"),
    });
    const items = [blocked, readyLate, blocker, readyTie, readyEarly];
    // Ready group by rank then number; the blocker is itself Ready next, so it sits in that
    // group by its rank. The blocked card is last despite its rank 1.
    expect(plannedIds(items)).toEqual(["ready3", "ready3b", "ready5", "blocker", "blocked1"]);
  });

  test("a snoozed ready card does not take a Ready-next slot", () => {
    const snoozed = item({
      id: "snoozed",
      number: 20,
      title: "1. Snoozed ready",
      snoozedUntil: now + HOUR,
    });
    const ready = item({ id: "ready", number: 90, title: "9. Ready" });
    const blocker = item({ id: "blocker", number: 37, title: "8. Blocker" });
    const blocked = item({
      id: "blocked",
      number: 30,
      title: "2. Blocked",
      description: dependsOn("Eng-Lead #37"),
    });
    const items = [snoozed, blocked, ready, blocker];
    const board = buildBoard(items, { now });
    expect(board.dependencies.get("snoozed")?.snoozed).toBe(true);
    expect(board.dependencies.get("snoozed")?.readyNext).toBe(false);
    // Unsnoozed Ready next first (the scramble-free blocker then the rank 9 card);
    // the snoozed card is not among them and follows with the blocked card.
    expect(plannedIds(items)).toEqual(["blocker", "ready", "snoozed", "blocked"]);
  });

  test("other columns keep newest-first order", () => {
    const older = item({ id: "older", status: "in_progress", changedAt: now - 10 });
    const newer = item({ id: "newer", status: "in_progress", changedAt: now - 1 });
    const board = buildBoard([older, newer], { now });
    expect(board.columns.find((c) => c.key === "in_progress")?.items.map((i) => i.id)).toEqual([
      "newer",
      "older",
    ]);
  });
});

describe("promotion", () => {
  test("completing the last blocker promotes the card, and reopening blocks it again", () => {
    const blocker = (status: Item["status"]) =>
      item({
        id: "b37",
        number: 37,
        title: "8. Blocker",
        status,
        closedAt: status === "done" ? now - HOUR : null,
      });
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: dependsOn("Eng-Lead #37"),
    });
    const ready = item({ id: "ready", number: 90, title: "9. Ready" });

    const before = buildBoard([blocker("planned"), card, ready], { now });
    expect(before.dependencies.get("card")?.blockedLabel).toBe("Blocked by Eng-Lead #37");
    expect(plannedIds([blocker("planned"), card, ready])).toEqual(["b37", "ready", "card"]);

    const after = buildBoard([blocker("done"), card, ready], { now });
    expect(after.dependencies.get("card")?.readyNext).toBe(true);
    expect(after.dependencies.get("card")?.blockedLabel).toBeNull();
    expect(plannedIds([blocker("done"), card, ready])).toEqual(["card", "ready"]);

    const reopened = buildBoard([blocker("planned"), card, ready], { now });
    expect(reopened.dependencies.get("card")?.readyNext).toBe(false);
    expect(reopened.dependencies.get("card")?.blockedLabel).toBe("Blocked by Eng-Lead #37");
    expect(plannedIds([blocker("planned"), card, ready])).toEqual(["b37", "ready", "card"]);
  });
});

describe("detail chain", () => {
  test("withDependencyChain resolves statuses and flags a loop for the detail", () => {
    const detail = parseItemDetail(
      JSON.stringify({
        ok: true,
        result: {
          item: {
            uid: "itm_eng_38",
            number: 38,
            owner: { name: "Eng-Lead" },
            title: "2. Publish the report page",
            status: "planned",
            description: dependsOn("Eng-Lead #37", "Eng-Lead #99"),
          },
          events: [],
        },
      }),
    );
    const blocker = item({ id: "b37", number: 37, title: "1. Build the report data" });
    const resolved = withDependencyChain(detail, [blocker], now);
    expect(resolved.dependencies.prerequisites).toEqual([
      expect.objectContaining({
        label: "Eng-Lead #37",
        itemId: "b37",
        title: "1. Build the report data",
        status: "planned",
        statusLabel: "Planned",
        missing: false,
      }),
      expect.objectContaining({ label: "Eng-Lead #99", missing: true, statusLabel: null }),
    ]);
    expect(resolved.dependencies.loop).toBe(false);

    const loopDetail = parseItemDetail(
      JSON.stringify({
        ok: true,
        result: {
          item: {
            uid: "itm_loop",
            number: 1,
            owner: { name: "Eng-Lead" },
            title: "1. Loop",
            status: "planned",
            description: dependsOn("Eng-Lead #1"),
          },
          events: [],
        },
      }),
    );
    expect(withDependencyChain(loopDetail, [], now).dependencies.loop).toBe(true);
  });
});
