import { describe, expect, test } from "bun:test";
import { buildBoard, type Item, mergePages, parsePage } from "../src/board";
import {
  decisionReasonLabel,
  focusFallbackId,
  globalDecisionCount,
  globalDecisions,
  isYours,
  readOnlyDetail,
  restoredBoardState,
  snapshotBoardState,
} from "../src/decisions";

const item = (overrides: Partial<Item>): Item => ({
  id: "itm_1",
  number: 1,
  title: "A decision",
  status: "needs_you",
  owner: "atlas",
  assignee: null,
  doneMeans: null,
  description: null,
  snoozedUntil: null,
  changedAt: 1_000,
  // No creation time by default: ordering falls back to last change.
  closedAt: null,
  pr: null,
  questions: [],
  wait: null,
  workers: null,
  ...overrides,
  assigneeKind: overrides.assigneeKind ?? null,
  createdAt: overrides.createdAt ?? 0,
});

const yours = (overrides: Partial<Item>): Item =>
  item({ assignee: "You", assigneeKind: "owner", ...overrides });

describe("global count", () => {
  test("counts a Needs you item from a bot the filter hid", () => {
    const items = [
      item({ id: "itm_atlas_work", owner: "atlas", status: "in_progress" }),
      item({ id: "itm_nova_waiting", owner: "nova", status: "needs_you", changedAt: 500 }),
    ];
    // The board filter keeps nova off the board entirely...
    const board = buildBoard(items, { now: 10_000, bots: ["atlas"] });
    expect(board.columns.find((c) => c.key === "needs_you")?.items).toEqual([]);
    // ...but the global count still spans her.
    expect(globalDecisionCount(items)).toBe(1);
    expect(globalDecisions(items).map((e) => e.item.id)).toEqual(["itm_nova_waiting"]);
  });

  test("counts an open item assigned to you", () => {
    const items = [
      yours({ id: "itm_yours_planned", status: "planned" }),
      yours({ id: "itm_yours_waiting", status: "waiting", changedAt: 2_000 }),
      item({
        id: "itm_bots",
        status: "planned",
        assignee: "nova",
        assigneeKind: "bot",
        changedAt: 3_000,
      }),
      item({ id: "itm_unassigned", status: "in_progress", changedAt: 4_000 }),
    ];
    expect(globalDecisions(items).map((e) => e.item.id)).toEqual([
      "itm_yours_planned",
      "itm_yours_waiting",
    ]);
    expect(globalDecisionCount(items)).toBe(2);
  });

  test("a bot assignee named You is excluded and unlabelled", () => {
    const botNamedYou = item({
      id: "itm_bot_you",
      status: "planned",
      assignee: "You",
      assigneeKind: "bot",
    });
    expect(botNamedYou.assignee).toBe("You");
    expect(isYours(botNamedYou)).toBe(false);
    expect(globalDecisions([botNamedYou])).toEqual([]);
    expect(globalDecisionCount([botNamedYou])).toBe(0);
    expect(decisionReasonLabel([])).toBe("");
  });

  test("carries assignee kind and creation time from the CLI reply", () => {
    const page = parsePage(
      JSON.stringify({
        ok: true,
        result: {
          items: [
            {
              uid: "itm_bot_you",
              number: 3,
              owner: { name: "atlas" },
              assignee: { kind: "bot", name: "You" },
              title: "Held by a bot named You",
              status: "planned",
              links: [],
              createdAt: 111,
              updatedAt: 222,
              lastActivityAt: 333,
            },
            {
              uid: "itm_owner_held",
              number: 4,
              owner: { name: "atlas" },
              assignee: { kind: "owner" },
              title: "Held by you",
              status: "planned",
              links: [],
              createdAt: 444,
              updatedAt: 555,
              lastActivityAt: 666,
            },
          ],
        },
      }),
    );
    const botHeld = page.items.find((i) => i.id === "itm_bot_you");
    const ownerHeld = page.items.find((i) => i.id === "itm_owner_held");
    expect(botHeld?.assigneeKind).toBe("bot");
    expect(botHeld?.createdAt).toBe(111);
    expect(ownerHeld?.assigneeKind).toBe("owner");
    expect(ownerHeld?.assignee).toBe("You");
    expect(globalDecisions(page.items).map((e) => e.item.id)).toEqual(["itm_owner_held"]);
  });

  test("an item that is both Needs you and yours counts once", () => {
    const items = [yours({ id: "itm_both", status: "needs_you" })];
    const entries = globalDecisions(items);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.reasons).toEqual(["needs_you", "yours"]);
    expect(decisionReasonLabel(entries[0]?.reasons ?? [])).toBe("Needs you · Yours");
    expect(globalDecisionCount(items)).toBe(1);
  });

  test("closed items never count, even when assigned to you", () => {
    const items = [
      yours({ id: "itm_done", status: "done", changedAt: 9_000 }),
      yours({ id: "itm_canceled", status: "canceled", changedAt: 8_000 }),
    ];
    expect(globalDecisions(items)).toEqual([]);
    expect(globalDecisionCount(items)).toBe(0);
  });

  test("a repeated item id counts once", () => {
    const first = item({ id: "itm_dup", changedAt: 1_000 });
    const items = [first, item({ id: "itm_dup", title: "Copy", changedAt: 9_000 })];
    const entries = globalDecisions(items);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.item.title).toBe("A decision");
  });
});

describe("global list span and order", () => {
  test("includes items in hidden columns and from hidden bots", () => {
    const items = [
      item({ id: "itm_hidden_col", owner: "atlas", status: "needs_you", changedAt: 100 }),
      yours({ id: "itm_hidden_bot", owner: "nova", status: "planned", changedAt: 200 }),
      item({ id: "itm_shown", owner: "atlas", status: "in_progress", changedAt: 300 }),
    ];
    const settings = { order: [], hidden: ["needs_you", "planned"], hiddenBots: ["nova"] };
    const board = buildBoard(items, { now: 10_000, columnSettings: settings });
    const shownKeys = board.columns.map((c) => c.key);
    expect(shownKeys).not.toContain("needs_you");
    expect(shownKeys).not.toContain("planned");
    expect(board.columns.flatMap((c) => c.items.map((i) => i.id))).not.toContain("itm_hidden_bot");
    // The global list loses none of them to hiding.
    expect(globalDecisions(items).map((e) => e.item.id)).toEqual([
      "itm_hidden_col",
      "itm_hidden_bot",
    ]);
  });

  test("orders oldest first by creation time, so fresh activity keeps an old item first", () => {
    const items = [
      item({ id: "itm_young_quiet", createdAt: 200, changedAt: 1_000 }),
      item({ id: "itm_old_active", createdAt: 100, changedAt: 9_000 }),
      yours({ id: "itm_middle", status: "planned", createdAt: 150, changedAt: 5_000 }),
    ];
    expect(globalDecisions(items).map((e) => e.item.id)).toEqual([
      "itm_old_active",
      "itm_middle",
      "itm_young_quiet",
    ]);
  });

  test("orders by last change when no creation time is carried", () => {
    const items = [
      item({ id: "itm_newest", changedAt: 3_000 }),
      item({ id: "itm_oldest", changedAt: 1_000 }),
      yours({ id: "itm_middle", status: "planned", changedAt: 2_000 }),
    ];
    expect(globalDecisions(items).map((e) => e.item.id)).toEqual([
      "itm_oldest",
      "itm_middle",
      "itm_newest",
    ]);
  });

  test("breaks a tie by item id so the order is stable", () => {
    const items = [
      item({ id: "itm_b", changedAt: 1_000 }),
      item({ id: "itm_a", changedAt: 1_000 }),
    ];
    expect(globalDecisions(items).map((e) => e.item.id)).toEqual(["itm_a", "itm_b"]);
    expect(globalDecisions([...items].reverse()).map((e) => e.item.id)).toEqual(["itm_a", "itm_b"]);
  });

  test("spans bots in merged CLI pages and reads owner assignment from the reply", () => {
    const pageFor = (uid: string, bot: string, status: string, assignee: object, at: number) =>
      parsePage(
        JSON.stringify({
          ok: true,
          result: {
            items: [
              {
                uid,
                number: 7,
                owner: { botId: `bot_${bot}`, name: bot },
                assignee,
                title: `${bot} item`,
                status,
                links: [],
                createdAt: at,
                updatedAt: at,
                lastActivityAt: at,
              },
            ],
          },
        }),
      );
    // Stubbed CLI shape only: two bots' pages, one owner-assigned, one Needs you.
    const items = mergePages([
      pageFor("itm_1", "nova", "planned", { kind: "owner" }, 100),
      pageFor("itm_2", "atlas", "needs_you", { kind: "bot", name: "atlas" }, 200),
    ]);
    expect(items.find((i) => i.id === "itm_1")?.assignee).toBe("You");
    expect(items.find((i) => i.id === "itm_1")?.assigneeKind).toBe("owner");
    expect(items.find((i) => i.id === "itm_2")?.assigneeKind).toBeNull();
    expect(globalDecisions(items).map((e) => e.item.id)).toEqual(["itm_1", "itm_2"]);
    expect(globalDecisionCount(items)).toBe(2);
  });
});

describe("focusFallbackId", () => {
  const before = ["a", "b", "c", "d"];

  test("keeps the focused row when it survives", () => {
    expect(focusFallbackId(before, "b", ["a", "b", "c", "d"])).toBe("b");
  });

  test("moves to the next surviving row when the focused row is removed", () => {
    expect(focusFallbackId(before, "b", ["a", "c", "d"])).toBe("c");
    expect(focusFallbackId(before, "b", ["a", "d"])).toBe("d");
  });

  test("moves to the previous surviving row when nothing after it survives", () => {
    expect(focusFallbackId(before, "d", ["a", "b", "c"])).toBe("c");
    expect(focusFallbackId(before, "d", ["b"])).toBe("b");
  });

  test("returns null when no row survives", () => {
    expect(focusFallbackId(before, "b", [])).toBeNull();
    expect(focusFallbackId([], "b", ["a"])).toBeNull();
  });
});

describe("readOnlyDetail", () => {
  test("builds a read-only payload from the loaded list item with no write path", () => {
    const held = yours({
      id: "itm_held",
      status: "needs_you",
      number: 9,
      title: "Pick a colour",
      description: "Depends on: [atlas #1](item:1)",
      doneMeans: "You pick.",
      pr: { number: 12, url: "https://example.com/12" },
      questions: [
        {
          id: "e1",
          prompt: "Which?",
          context: null,
          options: [{ label: "Red", detail: null, recommended: false }],
          multiple: false,
        },
      ],
    });
    const all = [held, item({ id: "itm_base", number: 1, status: "done", title: "Base" })];
    const detail = readOnlyDetail(held, all, 10_000);
    expect(detail.questions).toEqual([]);
    expect(detail.version).toBeNull();
    expect(detail.history).toEqual([]);
    expect(detail.links).toEqual([]);
    expect(detail.prs).toEqual([
      { number: 12, url: "https://example.com/12", state: null, title: null },
    ]);
    expect(detail.assignee).toBe("You");
    expect(detail.statusLabel).toBe("Needs you");
    expect(detail.dependencies.prerequisites[0]?.satisfied).toBe(true);
  });

  test("labels a bot-held item with the bot's name, never as yours", () => {
    const heldByBot = item({ assignee: "ember", assigneeKind: "bot", status: "in_progress" });
    expect(readOnlyDetail(heldByBot, [heldByBot], 10_000).assignee).toBe("ember");
  });
});

describe("board state snapshot", () => {
  test("closing restores the exact prior board state", () => {
    const state = {
      bots: ["atlas"],
      columnSettings: {
        order: ["planned", "needs_you"],
        hidden: ["done"],
        hiddenBots: ["nova"],
        plannedBlockedOpen: true,
      },
      boardScrollLeft: 240,
      boardScrollTop: 60,
      windowScrollY: 180,
      focusedCardId: "itm_42",
    };
    const snapshot = snapshotBoardState(state);
    // Later edits to the live state must not reach into the snapshot.
    state.bots.push("nova");
    state.columnSettings.hidden.push("waiting");
    state.columnSettings.order.reverse();
    expect(snapshot.bots).toEqual(["atlas"]);
    expect(snapshot.columnSettings.hidden).toEqual(["done"]);
    expect(snapshot.columnSettings.order).toEqual(["planned", "needs_you"]);

    const restored = restoredBoardState(snapshot);
    expect(restored).toEqual({
      bots: ["atlas"],
      columnSettings: {
        order: ["planned", "needs_you"],
        hidden: ["done"],
        hiddenBots: ["nova"],
        plannedBlockedOpen: true,
      },
      boardScrollLeft: 240,
      boardScrollTop: 60,
      windowScrollY: 180,
      focusedCardId: "itm_42",
    });
    // And applying it never aliases the snapshot itself.
    restored.bots.push("ember");
    restored.columnSettings.hiddenBots.push("ember");
    expect(snapshot.bots).toEqual(["atlas"]);
    expect(snapshot.columnSettings.hiddenBots).toEqual(["nova"]);
  });

  test("a snapshot with nothing focused closes back to no focus", () => {
    const snapshot = snapshotBoardState({
      bots: [],
      columnSettings: { order: [], hidden: [], hiddenBots: [] },
      boardScrollLeft: 0,
      boardScrollTop: 0,
      windowScrollY: 0,
      focusedCardId: null,
    });
    expect(restoredBoardState(snapshot).focusedCardId).toBeNull();
    expect(restoredBoardState(snapshot).columnSettings).toEqual({
      order: [],
      hidden: [],
      hiddenBots: [],
    });
  });
});
