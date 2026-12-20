import { describe, expect, test } from "bun:test";
import {
  type BotWorkRow,
  collectLinkedDispatchIds,
  findOrphanWorkers,
  linkedDispatchIds,
  normalizeItem,
  parseBotWorkList,
} from "../src/board";

const row = (over: Partial<BotWorkRow> = {}): BotWorkRow => ({
  dispatchId: "ctx_row",
  state: "working",
  agent: "opencode",
  title: "Do the thing",
  startedAt: 1_000,
  pr: null,
  workspace: "ws-a",
  source: "Home",
  server: null,
  retryOf: null,
  followUpOf: null,
  ...over,
});

const dispatchLink = (over: Record<string, unknown> = {}) => ({
  kind: "dispatch",
  ref: "ctx_orig",
  latest: "ctx_latest",
  title: "Do the thing",
  state: "working",
  agent: "opencode",
  startedAt: 1_000,
  settledAt: null,
  report: null,
  reason: null,
  pr: null,
  ...over,
});

const itemWithLinks = (uid: string, links: unknown[]) =>
  normalizeItem({
    uid,
    number: 7,
    owner: { botId: "bot_atlas", name: "atlas" },
    assignee: { kind: "bot", botId: "bot_atlas", name: "atlas" },
    title: "Worker item",
    status: "in_progress",
    links,
  }) as NonNullable<ReturnType<typeof normalizeItem>>;

describe("linked dispatch ids from item links", () => {
  test("an item carries both the original ref and the latest id, deduped", () => {
    const item = itemWithLinks("itm_w", [
      dispatchLink({ startedAt: 1_000 }),
      dispatchLink({ ref: "ctx_latest", latest: "ctx_latest", startedAt: 2_000 }),
    ]);
    expect(item.dispatchIds).toEqual(["ctx_orig", "ctx_latest"]);
    expect([...collectLinkedDispatchIds([item])].sort()).toEqual(["ctx_latest", "ctx_orig"]);
  });

  test("a dispatch linked from two items contributes its ids once", () => {
    const a = itemWithLinks("itm_a", [dispatchLink()]);
    const b = itemWithLinks("itm_b", [dispatchLink()]);
    expect([...collectLinkedDispatchIds([a, b])].sort()).toEqual(["ctx_latest", "ctx_orig"]);
  });

  test("worker summaries join the linked set when an item carries no link ids", () => {
    const item = itemWithLinks("itm_w", [dispatchLink()]);
    const bare = { ...item };
    delete bare.dispatchIds;
    expect([...collectLinkedDispatchIds([bare])]).toEqual(["ctx_latest"]);
  });

  test("links with no ids and non-dispatch links contribute nothing", () => {
    expect(linkedDispatchIds([dispatchLink({ ref: null, latest: null }), { kind: "pr" }])).toEqual(
      [],
    );
    expect(linkedDispatchIds(undefined)).toEqual([]);
    expect(itemWithLinks("itm_w", [dispatchLink({ ref: null, latest: null })]).dispatchIds).toBe(
      undefined,
    );
  });
});

describe("orphan matching by dispatch id only", () => {
  const linked = new Set(["ctx_orig", "ctx_latest"]);
  const atlas = (rows: BotWorkRow[]) => [{ bot: "atlas", rows }];

  test("matched by the original ref is not an orphan", () => {
    const report = findOrphanWorkers(linked, atlas([row({ dispatchId: "ctx_orig" })]));
    expect(report).toEqual({ complete: true, orphans: [], total: 0, incompleteBots: [] });
  });

  test("matched by the latest id is not an orphan", () => {
    const report = findOrphanWorkers(linked, atlas([row({ dispatchId: "ctx_latest" })]));
    expect(report.complete).toBe(true);
    expect(report.total).toBe(0);
    expect(report.orphans).toEqual([]);
  });

  test("matched by neither is an orphan, carrying source and workspace", () => {
    const report = findOrphanWorkers(
      linked,
      atlas([
        row({
          dispatchId: "ctx_other",
          state: "dispatched",
          startedAt: 5_000,
          pr: { number: 9, url: "https://example.test/pr/9" },
          server: "srv-1",
        }),
      ]),
    );
    expect(report.complete).toBe(true);
    expect(report.total).toBe(1);
    expect(report.orphans).toEqual([
      {
        dispatchId: "ctx_other",
        bot: "atlas",
        agent: "opencode",
        title: "Do the thing",
        state: "dispatched",
        startedAt: 5_000,
        pr: { number: 9, url: "https://example.test/pr/9" },
        source: "Home",
        workspace: "ws-a",
        server: "srv-1",
      },
    ]);
  });

  test("a same-titled row with another dispatch id is still unmatched (never title-matched)", () => {
    // Identical title and agent to the linked worker: similarity proves nothing.
    const report = findOrphanWorkers(linked, atlas([row({ dispatchId: "ctx_twin" })]));
    expect(report.orphans.map((orphan) => orphan.dispatchId)).toEqual(["ctx_twin"]);
  });

  test("an id-less active row is neither matched nor listed as an orphan", () => {
    // The parser drops id-less rows outright...
    const rows = parseBotWorkList(
      JSON.stringify({
        ok: true,
        result: {
          botName: "atlas",
          items: [row({ dispatchId: "ctx_kept" }), { state: "working", title: "Do the thing" }],
          workspaces: [],
        },
      }),
    );
    expect(rows.map((entry) => entry.dispatchId)).toEqual(["ctx_kept"]);
    // ...and the comparison itself refuses an identifiable-less row even if one arrives.
    const report = findOrphanWorkers(linked, atlas([row({ dispatchId: "" })]));
    expect(report.orphans).toEqual([]);
    expect(report.total).toBe(0);
  });

  test.each(["working", "running", "active", "in_progress", "dispatched"])(
    "state %s counts as active",
    (state) => {
      const report = findOrphanWorkers(linked, atlas([row({ dispatchId: "ctx_live", state })]));
      expect(report.orphans.map((orphan) => orphan.dispatchId)).toEqual(["ctx_live"]);
    },
  );

  test("finished, failed, and unknown unmatched rows are not orphans", () => {
    const report = findOrphanWorkers(
      linked,
      atlas([
        row({ dispatchId: "ctx_done", state: "completed" }),
        row({ dispatchId: "ctx_dead", state: "failed" }),
        row({ dispatchId: "ctx_odd", state: "mystery" }),
        row({ dispatchId: "ctx_none", state: null }),
      ]),
    );
    expect(report.orphans).toEqual([]);
    expect(report.total).toBe(0);
  });

  test("the same dispatch twice in one list, or in two lists, lists once", () => {
    const twice = findOrphanWorkers(linked, [
      { bot: "atlas", rows: [row({ dispatchId: "ctx_dup" }), row({ dispatchId: "ctx_dup" })] },
    ]);
    expect(twice.orphans.map((orphan) => orphan.dispatchId)).toEqual(["ctx_dup"]);
    expect(twice.total).toBe(1);

    const acrossBots = findOrphanWorkers(linked, [
      { bot: "atlas", rows: [row({ dispatchId: "ctx_dup" })] },
      { bot: "nova", rows: [row({ dispatchId: "ctx_dup" })] },
    ]);
    expect(acrossBots.orphans).toHaveLength(1);
    expect(acrossBots.orphans[0]?.bot).toBe("atlas");
  });

  test("orphans sort newest start first, no start time last", () => {
    const report = findOrphanWorkers(
      linked,
      atlas([
        row({ dispatchId: "ctx_old", startedAt: 1_000 }),
        row({ dispatchId: "ctx_new", startedAt: 9_000 }),
        row({ dispatchId: "ctx_na", startedAt: null }),
      ]),
    );
    expect(report.orphans.map((orphan) => orphan.dispatchId)).toEqual([
      "ctx_new",
      "ctx_old",
      "ctx_na",
    ]);
  });
});

describe("coverage and conclusion suppression", () => {
  const linked = new Set(["ctx_orig", "ctx_latest"]);

  test("one bot page failing makes coverage incomplete and suppresses the conclusion, even at zero orphans", () => {
    const report = findOrphanWorkers(
      linked,
      [{ bot: "atlas", rows: [row({ dispatchId: "ctx_latest" })] }],
      ["nova"],
    );
    expect(report.complete).toBe(false);
    expect(report.orphans).toEqual([]);
    expect(report.incompleteBots).toEqual(["nova"]);
    // No conclusion payload: a reader cannot extract "no orphans" or any count.
    expect("total" in report).toBe(false);
    expect(report.total).toBeUndefined();
  });

  test("an empty successful bot list is complete-empty, distinct from failed", () => {
    const report = findOrphanWorkers(
      linked,
      [
        { bot: "atlas", rows: [row({ dispatchId: "ctx_latest" })] },
        { bot: "nova", rows: [] },
      ],
      [],
    );
    expect(report).toEqual({ complete: true, orphans: [], total: 0, incompleteBots: [] });
  });

  test("partial failure still lists orphans found on bots that read, with no total", () => {
    const report = findOrphanWorkers(
      linked,
      [{ bot: "atlas", rows: [row({ dispatchId: "ctx_other" })] }],
      ["nova", "nova"],
    );
    expect(report.complete).toBe(false);
    expect(report.orphans.map((orphan) => orphan.dispatchId)).toEqual(["ctx_other"]);
    expect(report.incompleteBots).toEqual(["nova"]);
    expect("total" in report).toBe(false);
  });
});

describe("retry lineage covers predecessors of linked dispatches", () => {
  const linkedRetry = new Set(["ctx_retry"]);

  test("a running predecessor of a linked retry is not an orphan", () => {
    const report = findOrphanWorkers(linkedRetry, [
      {
        bot: "atlas",
        rows: [
          row({ dispatchId: "ctx_retry", retryOf: "ctx_mid" }),
          row({ dispatchId: "ctx_mid", title: "Earlier attempt" }),
        ],
      },
    ]);
    expect(report.complete).toBe(true);
    expect(report.total).toBe(0);
    expect(report.orphans).toEqual([]);
  });

  test("a chain longer than one hop is covered transitively, and only along lineage", () => {
    const report = findOrphanWorkers(linkedRetry, [
      {
        bot: "atlas",
        rows: [
          row({ dispatchId: "ctx_retry", retryOf: "ctx_mid" }),
          row({ dispatchId: "ctx_mid", retryOf: "ctx_first" }),
          row({ dispatchId: "ctx_first" }),
          row({ dispatchId: "ctx_unrelated", title: "No lineage to any linked dispatch" }),
        ],
      },
    ]);
    expect(report.orphans.map((orphan) => orphan.dispatchId)).toEqual(["ctx_unrelated"]);
    expect(report.total).toBe(1);
  });

  test("a follow-up predecessor of a linked dispatch is covered the same way", () => {
    const report = findOrphanWorkers(linkedRetry, [
      {
        bot: "atlas",
        rows: [
          row({ dispatchId: "ctx_retry", followUpOf: "ctx_parent" }),
          row({ dispatchId: "ctx_parent" }),
        ],
      },
    ]);
    expect(report.orphans).toEqual([]);
    expect(report.total).toBe(0);
  });

  test("lineage ids parse from retryOfDispatchId and a followUpOf object, ids only", () => {
    const rows = parseBotWorkList(
      JSON.stringify({
        ok: true,
        result: {
          botName: "atlas",
          items: [
            { dispatchId: "ctx_a", state: "working", retryOfDispatchId: "ctx_before" },
            { dispatchId: "ctx_b", state: "working", followUpOf: { id: "ctx_parent" } },
            { dispatchId: "ctx_c", state: "working", retryOf: "ctx_named" },
          ],
          workspaces: [],
        },
      }),
    );
    expect(rows.map((entry) => [entry.dispatchId, entry.retryOf, entry.followUpOf])).toEqual([
      ["ctx_a", "ctx_before", null],
      ["ctx_b", null, "ctx_parent"],
      ["ctx_c", "ctx_named", null],
    ]);
  });
});

describe("work list source and server labels", () => {
  test("a source object reads as its title label and a server string as itself", () => {
    const rows = parseBotWorkList(
      JSON.stringify({
        ok: true,
        result: {
          botName: "atlas",
          items: [
            {
              dispatchId: "ctx_one",
              state: "working",
              source: { source: "app", title: "Home" },
              server: "srv-1",
              workspace: "ws-a",
            },
            {
              dispatchId: "ctx_two",
              state: "working",
              source: "terminal",
              server: { id: "srv-2", name: "Build box" },
            },
          ],
          workspaces: [],
        },
      }),
    );
    expect(rows.map((entry) => [entry.source, entry.server, entry.workspace])).toEqual([
      ["Home", "srv-1", "ws-a"],
      ["terminal", "Build box", null],
    ]);
  });
});
