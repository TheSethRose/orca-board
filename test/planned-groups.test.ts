import { describe, expect, test } from "bun:test";
import {
  buildBoard,
  type Item,
  initialColumnSettings,
  parseColumnSettings,
  partitionPlanned,
  plannedBlocked,
  resolveDependencies,
  setColumnHidden,
  setPlannedBlockedOpen,
  waitingOnLabels,
} from "../src/board";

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
  questions: [],
  workers: null,
  ...over,
  description: over.description ?? null,
  snoozedUntil: over.snoozedUntil ?? null,
  wait: over.wait ?? null,
  assigneeKind: over.assigneeKind ?? null,
  createdAt: over.createdAt ?? 0,
});

const groupOf = (items: Item[], id: string): string => {
  const dependencies = resolveDependencies(items, now);
  const { ready, blocked } = partitionPlanned(items, dependencies);
  if (ready.some((entry) => entry.id === id)) return "ready";
  if (blocked.some((entry) => entry.id === id)) return "blocked";
  return "absent";
};

describe("Planned Ready/Blocked partition", () => {
  test("no Depends on line is Ready, and waits on nothing", () => {
    const card = item({ id: "card", number: 40 });
    const state = resolveDependencies([card], now).get("card");
    expect(plannedBlocked(state)).toBe(false);
    expect(waitingOnLabels(state)).toEqual([]);
    expect(groupOf([card], "card")).toBe("ready");
  });

  test("every prerequisite Done is Ready", () => {
    const done = item({ id: "done37", number: 37, status: "done", title: "37. Foundation" });
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: dependsOn("Eng-Lead #37"),
    });
    expect(groupOf([done, card], "card")).toBe("ready");
  });

  test("an unfinished prerequisite is Blocked and named", () => {
    const blocker = item({ id: "p37", number: 37, title: "1. Foundation" });
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: dependsOn("Eng-Lead #37"),
    });
    const state = resolveDependencies([blocker, card], now).get("card");
    expect(plannedBlocked(state)).toBe(true);
    expect(waitingOnLabels(state)).toEqual(["Eng-Lead #37"]);
    expect(groupOf([blocker, card], "card")).toBe("blocked");
  });

  test("a missing prerequisite is Blocked and named", () => {
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: dependsOn("Eng-Lead #99"),
    });
    const state = resolveDependencies([card], now).get("card");
    expect(plannedBlocked(state)).toBe(true);
    expect(waitingOnLabels(state)).toEqual(["Eng-Lead #99"]);
  });

  test("a canceled prerequisite is Blocked and named", () => {
    const canceled = item({ id: "c37", number: 37, status: "canceled", title: "1. Foundation" });
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: dependsOn("Eng-Lead #37"),
    });
    const state = resolveDependencies([canceled, card], now).get("card");
    expect(state?.unsatisfied[0]?.canceled).toBe(true);
    expect(plannedBlocked(state)).toBe(true);
    expect(waitingOnLabels(state)).toEqual(["Eng-Lead #37"]);
  });

  test("every unfinished prerequisite is listed, in recommended order", () => {
    const p37 = item({ id: "p37", number: 37, title: "1. Foundation" });
    const p38 = item({ id: "p38", number: 38, title: "1. Second foundation" });
    const done39 = item({ id: "d39", number: 39, status: "done", title: "1. Done already" });
    const card = item({
      id: "card",
      number: 40,
      title: "4. Publish",
      description: dependsOn("Eng-Lead #99", "Eng-Lead #38", "Eng-Lead #39", "Eng-Lead #37"),
    });
    const state = resolveDependencies([p37, p38, done39, card], now).get("card");
    expect(waitingOnLabels(state)).toEqual(["Eng-Lead #37", "Eng-Lead #38", "Eng-Lead #99"]);
  });

  test("a dependency loop is Blocked and names the cards in the cycle", () => {
    const a = item({
      id: "a37",
      number: 37,
      title: "1. Alpha",
      description: dependsOn("Eng-Lead #38"),
    });
    const b = item({
      id: "b38",
      number: 38,
      title: "2. Beta",
      description: dependsOn("Eng-Lead #37"),
    });
    const states = resolveDependencies([a, b], now);
    expect(plannedBlocked(states.get("a37"))).toBe(true);
    expect(waitingOnLabels(states.get("a37"))).toEqual(["Eng-Lead #38"]);
    expect(waitingOnLabels(states.get("b38"))).toEqual(["Eng-Lead #37"]);
  });

  test("a malformed Depends on line is Blocked and names itself", () => {
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: "Depends on: [Eng-Lead #37](item:37) soon",
    });
    const state = resolveDependencies([card], now).get("card");
    expect(state?.invalid).toBe(true);
    expect(plannedBlocked(state)).toBe(true);
    expect(waitingOnLabels(state)).toEqual(["Malformed Depends on line"]);
  });

  test("a snoozed card with nothing unfinished is Ready, though not ready-next", () => {
    const card = item({ id: "card", number: 38, snoozedUntil: now + DAY });
    const state = resolveDependencies([card], now).get("card");
    expect(state?.snoozed).toBe(true);
    expect(state?.readyNext).toBe(false);
    expect(plannedBlocked(state)).toBe(false);
    expect(groupOf([card], "card")).toBe("ready");
  });

  test("a snoozed card with an unfinished prerequisite is Blocked", () => {
    const blocker = item({ id: "p37", number: 37, title: "1. Foundation" });
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: dependsOn("Eng-Lead #37"),
      snoozedUntil: now + DAY,
    });
    expect(groupOf([blocker, card], "card")).toBe("blocked");
  });

  test("every Planned card lands in exactly one group", () => {
    const items = [
      item({ id: "done37", number: 37, status: "done", title: "1. Foundation" }),
      item({ id: "free", number: 40, title: "4. Free card" }),
      item({
        id: "waiting",
        number: 41,
        title: "5. Waiting card",
        description: dependsOn("Eng-Lead #42"),
      }),
      item({ id: "p42", number: 42, title: "1. Late foundation" }),
      item({
        id: "missing",
        number: 43,
        title: "6. Missing blocker card",
        description: dependsOn("Eng-Lead #99"),
      }),
      item({
        id: "invalid",
        number: 44,
        title: "7. Invalid card",
        description: "Depends on: [Eng-Lead #42](item:42",
      }),
    ];
    const planned = items.filter((entry) => entry.status === "planned");
    const { ready, blocked } = partitionPlanned(planned, resolveDependencies(items, now));
    const grouped = [...ready, ...blocked].map((entry) => entry.id).sort();
    expect(grouped).toEqual(planned.map((entry) => entry.id).sort());
    expect(new Set([...ready, ...blocked].map((entry) => entry.id)).size).toBe(planned.length);
    expect(ready.map((entry) => entry.id)).toEqual(["free", "p42"]);
    expect(blocked.map((entry) => entry.id).sort()).toEqual(["invalid", "missing", "waiting"]);
  });

  test("group order follows the board order: unsnoozed ready first, then recommended order", () => {
    const items = [
      item({ id: "blocker", number: 50, title: "1. Foundation work" }),
      item({
        id: "blocked2",
        number: 52,
        title: "2. Blocked second",
        description: dependsOn("Eng-Lead #50"),
      }),
      item({ id: "ready1", number: 53, title: "1. Ready first", changedAt: now - 2 * HOUR }),
      item({
        id: "readySnoozed",
        number: 54,
        title: "3. Ready but snoozed",
        snoozedUntil: now + DAY,
      }),
      item({
        id: "blocked4",
        number: 55,
        title: "4. Blocked fourth",
        description: dependsOn("Eng-Lead #99"),
      }),
    ];
    const board = buildBoard(items, { now });
    const planned = board.columns.find((column) => column.key === "planned")?.items ?? [];
    const { ready, blocked } = partitionPlanned(planned, board.dependencies);
    // The snoozed ready card leaves the column while snoozed, so the group order
    // here covers the unsnoozed cards; it waits in the snoozed list instead.
    expect(ready.map((entry) => entry.id)).toEqual(["blocker", "ready1"]);
    expect(blocked.map((entry) => entry.id)).toEqual(["blocked2", "blocked4"]);
    expect(board.snoozed.map((entry) => entry.id)).toEqual(["readySnoozed"]);
  });
});

describe("Blocked-open setting", () => {
  test("absent means closed, and the older shape migrates intact", () => {
    const parsed = parseColumnSettings(
      '{"order":["planned","done"],"hidden":["done"],"hiddenBots":["ember"]}',
    );
    expect(parsed).toEqual({ order: ["planned", "done"], hidden: ["done"], hiddenBots: ["ember"] });
    expect(parsed?.plannedBlockedOpen).toBeUndefined();
    expect(
      initialColumnSettings('{"order":["done"],"hidden":[],"hiddenBots":["nova"]}', null),
    ).toEqual({ order: ["done"], hidden: [], hiddenBots: ["nova"] });
  });

  test("only an exact true opens the group; malformed values fall back to closed", () => {
    expect(parseColumnSettings('{"plannedBlockedOpen":true}')?.plannedBlockedOpen).toBe(true);
    for (const value of ['"yes"', "1", "{}", "[]", "null"]) {
      const parsed = parseColumnSettings(`{"order":["done"],"plannedBlockedOpen":${value}}`);
      expect(parsed?.order).toEqual(["done"]);
      expect(parsed?.plannedBlockedOpen).toBeUndefined();
    }
  });

  test("opening and closing keeps order, hidden columns and hidden bots", () => {
    const base = { order: ["done", "planned"], hidden: ["waiting"], hiddenBots: ["ghost"] };
    const open = setPlannedBlockedOpen(base, true);
    expect(open).toEqual({ ...base, plannedBlockedOpen: true });
    expect(setPlannedBlockedOpen(open, false)).toEqual(base);
    expect(setColumnHidden(open, "done", true)).toEqual({
      order: ["done", "planned"],
      hidden: ["waiting", "done"],
      hiddenBots: ["ghost"],
      plannedBlockedOpen: true,
    });
  });
});
