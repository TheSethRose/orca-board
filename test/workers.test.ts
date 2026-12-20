import { describe, expect, test } from "bun:test";
import {
  classifyWorkerState,
  normalizeItem,
  ParseError,
  parseBotWorkList,
  parseBotWorkListPage,
  parseWorkerProgress,
  primaryWorker,
  summarizeWorkers,
  WORKER_STATE_LABELS,
  type WorkerState,
  type WorkerSummary,
  workerCardIdentity,
} from "../src/board";
import { readDetailFixture } from "../src/detail";
import { readFixture } from "../src/fixture";
import { fetchBotWorkList, fetchWorkerProgress, type Runner } from "../src/orca";

const dispatchLink = (over: Record<string, unknown> = {}) => ({
  kind: "dispatch",
  ref: "ctx_orig",
  latest: "ctx_latest",
  title: "Do the thing",
  state: "working",
  agent: "opencode",
  host: null,
  startedAt: 1_000,
  settledAt: null,
  report: null,
  reason: null,
  pr: null,
  ...over,
});

const rawWithLinks = (links: unknown[], over: Record<string, unknown> = {}) => ({
  uid: "itm_w",
  number: 7,
  owner: { botId: "bot_atlas", name: "atlas" },
  assignee: { kind: "bot", botId: "bot_atlas", name: "atlas" },
  title: "Worker item",
  status: "in_progress",
  links,
  ...over,
});

const workersOf = (links: unknown[], over: Record<string, unknown> = {}) =>
  normalizeItem(rawWithLinks(links, over))?.workers ?? null;

describe("dedupe by latest dispatch", () => {
  test("an original and its latest dispatch show once, under the latest id", () => {
    const workers = workersOf([
      dispatchLink({ startedAt: 1_000 }),
      dispatchLink({ ref: "ctx_latest", latest: "ctx_latest", startedAt: 2_000 }),
    ]);
    expect(workers).toHaveLength(1);
    expect(workers?.[0]?.dispatchId).toBe("ctx_latest");
    expect(workers?.[0]?.startedAt).toBe(1_000);
  });

  test("two originals sharing one latest dispatch are one worker", () => {
    const workers = workersOf([
      dispatchLink({ ref: "ctx_a" }),
      dispatchLink({ ref: "ctx_b", state: "completed", settledAt: 5_000 }),
    ]);
    expect(workers).toHaveLength(1);
    expect(workers?.[0]?.dispatchId).toBe("ctx_latest");
    expect(workers?.[0]?.state).toBe("finished");
    expect(workers?.[0]?.settledAt).toBe(5_000);
  });

  test("evidence merges: the newest row supplies the note, the oldest the start", () => {
    const workers = workersOf([
      dispatchLink({ startedAt: 1_000 }),
      dispatchLink({
        ref: "ctx_latest",
        startedAt: 3_000,
        progressNote: "Halfway through the tests",
        progressUpdatedAt: 4_000,
      }),
    ]);
    expect(workers).toHaveLength(1);
    expect(workers?.[0]?.note).toBe("Halfway through the tests");
    expect(workers?.[0]?.noteAt).toBe(4_000);
    expect(workers?.[0]?.startedAt).toBe(1_000);
  });

  test("similar names alone never merge two dispatches", () => {
    const workers = workersOf([
      dispatchLink({ ref: "ctx_one", latest: null }),
      dispatchLink({ ref: "ctx_two", latest: null }),
    ]);
    expect(workers).toHaveLength(2);
    expect(workers?.map((w) => w.dispatchId)).toEqual(["ctx_one", "ctx_two"]);
  });

  test("rows with no dispatch id prove no worker and drop out", () => {
    const workers = workersOf([
      dispatchLink({ ref: null, latest: null }),
      dispatchLink({ ref: "ctx_kept", latest: null }),
    ]);
    expect(workers?.map((w) => w.dispatchId)).toEqual(["ctx_kept"]);
  });
});

describe("classification", () => {
  test.each<[string | null, WorkerState]>([
    ["working", "running"],
    ["active", "running"],
    ["completed", "finished"],
    ["succeeded", "finished"],
    ["failed", "failed"],
    ["stopped", "failed"],
    ["mystery", "unknown"],
    [null, "unknown"],
  ])("state %j reads as %s", (raw, expected) => {
    expect(classifyWorkerState(raw)).toBe(expected);
  });

  test("a running worker carries its progress note and time", () => {
    const workers = workersOf([
      dispatchLink({ progressNote: "Building the thing", progressUpdatedAt: 9_000 }),
    ]);
    expect(workers?.[0]).toMatchObject({
      state: "running",
      stateLabel: "Running",
      note: "Building the thing",
      noteAt: 9_000,
    });
  });

  test("the latest dispatch outcome wins over an older dispatch settling later", () => {
    const workers = workersOf([
      // Older dispatch: completed with a report, settled AFTER the latest retry failed.
      dispatchLink({
        ref: "ctx_orig",
        latest: "ctx_latest",
        state: "completed",
        settledAt: 9_000,
        startedAt: 1_000,
        report: { subject: "Old finish", body: "Old report body" },
      }),
      // Latest dispatch's own row: failed earlier than the older settle time above.
      dispatchLink({
        ref: "ctx_latest",
        latest: "ctx_latest",
        state: "failed",
        settledAt: 5_000,
        startedAt: 2_000,
        reason: "Latest retry failed.",
      }),
    ]);
    expect(workers).toHaveLength(1);
    expect(workers?.[0]).toMatchObject({
      dispatchId: "ctx_latest",
      state: "failed",
      stateLabel: "Failed",
      reason: "Latest retry failed.",
      reportSubject: null,
      reportBody: null,
    });
  });

  test("a failed worker carries the failure reason as data", () => {
    const workers = workersOf([
      dispatchLink({ state: "failed", settledAt: 8_000, reason: "Tests timed out." }),
    ]);
    expect(workers?.[0]).toMatchObject({
      state: "failed",
      stateLabel: "Failed",
      reason: "Tests timed out.",
    });
  });

  test("a finished worker carries the final report as data", () => {
    const workers = workersOf([
      dispatchLink({
        state: "completed",
        settledAt: "2026-12-20 09:23:07",
        report: { subject: "Done", body: "All checks pass." },
      }),
    ]);
    expect(workers?.[0]).toMatchObject({
      state: "finished",
      stateLabel: "Finished",
      reportSubject: "Done",
      reportBody: "All checks pass.",
    });
    expect(typeof workers?.[0]?.settledAt).toBe("number");
  });

  test("unknown reads differently from failed", () => {
    const workers = workersOf([dispatchLink({ ref: "ctx_m", latest: null, state: "mystery" })]);
    expect(workers?.[0]?.state).toBe("unknown");
    expect(workers?.[0]?.stateLabel).toBe("State unknown");
    expect(WORKER_STATE_LABELS.unknown).not.toBe(WORKER_STATE_LABELS.failed);
    expect(WORKER_STATE_LABELS.unknown.toLowerCase()).not.toContain("fail");
  });

  test("malformed rows degrade to unknown without breaking the item", () => {
    const item = normalizeItem(
      rawWithLinks(
        [
          null,
          "junk",
          {},
          { kind: "other" },
          dispatchLink({ ref: "ctx_bad", latest: null, state: 42 }),
        ],
        { status: "planned" },
      ),
    );
    expect(item?.title).toBe("Worker item");
    expect(item?.workers).toHaveLength(1);
    expect(item?.workers?.[0]).toMatchObject({ dispatchId: "ctx_bad", state: "unknown" });
  });
});

describe("self work and no workers", () => {
  test("an In progress item held by its own bot, with no links, is self work", () => {
    const workers = workersOf([]);
    expect(workers).toHaveLength(1);
    expect(workers?.[0]).toMatchObject({
      dispatchId: null,
      state: "self",
      stateLabel: "Self work",
    });
  });

  test("an ID-less dispatch link blocks Self work", () => {
    // Self-assigned In progress (the workersOf default) with one raw dispatch link that
    // carries no dispatch id: not Self work, and no invented worker stands in for it.
    expect(workersOf([dispatchLink({ ref: null, latest: null })])).toBeNull();
  });

  test("an item with no linked workers and no self work stays unclassified", () => {
    expect(workersOf([], { status: "planned" })).toBeNull();
    expect(workersOf([], { status: "needs_you" })).toBeNull();
    expect(workersOf([], { assignee: { kind: "owner" } })).toBeNull();
    expect(
      workersOf([], {
        assignee: { kind: "bot", botId: "bot_nova", name: "nova" },
      }),
    ).toBeNull();
  });

  test("summarizeWorkers reads links the item data does not carry as none", () => {
    const context = { owner: "atlas", assigneeIsSelf: false, status: "planned" as const };
    expect(summarizeWorkers(undefined, context)).toBeNull();
    expect(summarizeWorkers("nope", context)).toBeNull();
    expect(summarizeWorkers([], context)).toBeNull();
  });
});

describe("card pick and identity", () => {
  const summary = (over: Partial<WorkerSummary>): WorkerSummary => ({
    dispatchId: "ctx_x",
    agent: "opencode",
    title: "T",
    state: "finished",
    stateLabel: "Finished",
    note: null,
    noteAt: null,
    reportSubject: null,
    reportBody: null,
    reason: null,
    startedAt: 1_000,
    settledAt: 2_000,
    pr: null,
    ...over,
  });

  test("running wins, then failed, then the latest finish", () => {
    const finished = summary({ dispatchId: "ctx_f", settledAt: 9_000 });
    const failed = summary({
      dispatchId: "ctx_e",
      state: "failed",
      stateLabel: "Failed",
      settledAt: 1_000,
    });
    const running = summary({ dispatchId: "ctx_r", state: "running", stateLabel: "Running" });
    expect(primaryWorker([finished, failed, running])?.dispatchId).toBe("ctx_r");
    expect(primaryWorker([finished, failed])?.dispatchId).toBe("ctx_e");
    expect(primaryWorker([finished])?.dispatchId).toBe("ctx_f");
    expect(primaryWorker(null)).toBeNull();
    expect(primaryWorker([])).toBeNull();
  });

  test("the latest finish wins among finishes", () => {
    const older = summary({ dispatchId: "ctx_old", settledAt: 1_000 });
    const newer = summary({ dispatchId: "ctx_new", settledAt: 9_000 });
    expect(primaryWorker([older, newer])?.dispatchId).toBe("ctx_new");
  });

  test("card identity is the owner for self work, else agent, else title", () => {
    expect(
      workerCardIdentity(summary({ state: "self", stateLabel: "Self work", agent: null }), "nova"),
    ).toBe("nova");
    expect(workerCardIdentity(summary({}), "nova")).toBe("opencode");
    expect(workerCardIdentity(summary({ agent: null }), "nova")).toBe("T");
  });
});

describe("Done card pick follows the latest dispatch", () => {
  const failedLink = (settledAt: number) =>
    dispatchLink({
      ref: "ctx_old_failed",
      latest: "ctx_old_failed",
      agent: "opencode",
      state: "failed",
      startedAt: settledAt - 500,
      settledAt,
      reason: "An early run failed.",
    });
  const finishedLink = (settledAt: number) =>
    dispatchLink({
      ref: "ctx_new_finished",
      latest: "ctx_new_finished",
      agent: "claude-code",
      state: "completed",
      startedAt: settledAt - 500,
      settledAt,
      report: { subject: "Finished shifts", body: "All checks pass." },
    });

  test("a Done item with an older failed run and a newer finished run reads Finished", () => {
    const item = normalizeItem(
      rawWithLinks([failedLink(1_000), finishedLink(9_000)], { status: "done" }),
    );
    expect(item?.workers).toHaveLength(2);
    expect(item?.workers?.map((worker) => worker.state).sort()).toEqual(["failed", "finished"]);
    const primary = primaryWorker(item?.workers, item?.status);
    expect(primary).toMatchObject({
      dispatchId: "ctx_new_finished",
      state: "finished",
      stateLabel: "Finished",
    });
    // The card counts every deduped worker but the primary: one left over here.
    expect((item?.workers?.length ?? 0) - 1).toBe(1);
  });

  test("a Done item whose latest dispatch failed still reads Failed", () => {
    const failed = dispatchLink({
      ref: "ctx_latest_failed",
      latest: "ctx_latest_failed",
      agent: "opencode",
      state: "failed",
      startedAt: 8_500,
      settledAt: 9_000,
      reason: "The last run failed.",
    });
    const finished = dispatchLink({
      ref: "ctx_earlier_finished",
      latest: "ctx_earlier_finished",
      agent: "claude-code",
      state: "completed",
      startedAt: 500,
      settledAt: 1_000,
      report: { subject: "Earlier finish", body: "Passed at the time." },
    });
    const item = normalizeItem(rawWithLinks([finished, failed], { status: "done" }));
    expect(primaryWorker(item?.workers, item?.status)).toMatchObject({
      dispatchId: "ctx_latest_failed",
      state: "failed",
      stateLabel: "Failed",
    });
  });

  test("a Done item with only finished runs reads Finished, as before", () => {
    const older = dispatchLink({
      ref: "ctx_first_finish",
      latest: "ctx_first_finish",
      state: "completed",
      startedAt: 500,
      settledAt: 1_000,
    });
    const newer = dispatchLink({
      ref: "ctx_second_finish",
      latest: "ctx_second_finish",
      state: "completed",
      startedAt: 8_500,
      settledAt: 9_000,
    });
    const item = normalizeItem(rawWithLinks([older, newer], { status: "done" }));
    expect(primaryWorker(item?.workers, item?.status)?.dispatchId).toBe("ctx_second_finish");
    expect(primaryWorker(item?.workers)?.dispatchId).toBe("ctx_second_finish");
  });

  test("a non-Done item with an older failed run and a newer finished run still reads Failed", () => {
    const item = normalizeItem(
      rawWithLinks([failedLink(1_000), finishedLink(9_000)], { status: "in_progress" }),
    );
    expect(primaryWorker(item?.workers, item?.status)).toMatchObject({
      dispatchId: "ctx_old_failed",
      state: "failed",
      stateLabel: "Failed",
    });
    expect(primaryWorker(item?.workers)?.dispatchId).toBe("ctx_old_failed");
  });

  test("a Canceled item keeps the rank order: an older failed run still headlines", () => {
    const item = normalizeItem(
      rawWithLinks([failedLink(1_000), finishedLink(9_000)], { status: "canceled" }),
    );
    expect(primaryWorker(item?.workers, item?.status)).toMatchObject({
      dispatchId: "ctx_old_failed",
      state: "failed",
      stateLabel: "Failed",
    });
  });

  test("a running worker on a Done item still wins over a finished run", () => {
    const running = dispatchLink({
      ref: "ctx_still_running",
      latest: "ctx_still_running",
      state: "working",
      startedAt: 500,
      settledAt: null,
      progressNote: "Still going",
      progressUpdatedAt: 600,
    });
    const item = normalizeItem(rawWithLinks([running, finishedLink(9_000)], { status: "done" }));
    expect(primaryWorker(item?.workers, item?.status)).toMatchObject({
      dispatchId: "ctx_still_running",
      state: "running",
      stateLabel: "Running",
    });
  });
});

describe("bot work list and worker progress replies", () => {
  test("parseBotWorkList reads rows and drops id-less rows", () => {
    const rows = parseBotWorkList(
      JSON.stringify({
        ok: true,
        result: {
          botName: "atlas",
          items: [
            {
              dispatchId: "ctx_one",
              state: "working",
              agent: "opencode",
              title: "Build it",
              startedAt: 1_000,
              pr: { number: 3, url: "https://example.test/pr/3" },
              workspace: "ws-a",
            },
            { state: "completed" },
            "junk",
          ],
          workspaces: [],
        },
      }),
    );
    expect(rows).toEqual([
      {
        dispatchId: "ctx_one",
        state: "working",
        agent: "opencode",
        title: "Build it",
        startedAt: 1_000,
        pr: { number: 3, url: "https://example.test/pr/3" },
        workspace: "ws-a",
        source: null,
        server: null,
        retryOf: null,
        followUpOf: null,
      },
    ]);
  });

  test("parseBotWorkListPage flags a partial signal in the reply and keeps its rows", () => {
    const page = (extra: Record<string, unknown>) =>
      JSON.stringify({
        ok: true,
        result: {
          botName: "atlas",
          items: [{ dispatchId: "ctx_one", state: "working" }],
          workspaces: [],
          ...extra,
        },
      });
    expect(parseBotWorkListPage(page({})).partial).toBe(false);
    expect(
      parseBotWorkListPage(page({ warning: "showing the first 10 workers only" })).partial,
    ).toBe(true);
    expect(parseBotWorkListPage(page({ truncated: true })).partial).toBe(true);
    expect(parseBotWorkListPage(page({ nextCursor: "more" })).partial).toBe(true);
    expect(
      parseBotWorkListPage(page({ warning: "showing the first 10 workers only" })).rows,
    ).toEqual([expect.objectContaining({ dispatchId: "ctx_one" })]);
    expect(parseBotWorkListPage(page({ warning: "" })).partial).toBe(false);
  });

  test("parseWorkerProgress reads the note, its time, and failure fields", () => {
    const progress = parseWorkerProgress(
      JSON.stringify({
        ok: true,
        result: {
          dispatch: {
            id: "ctx_one",
            status: "dispatched",
            progressNote: "On it now",
            progressUpdatedAt: "2026-12-20 09:23:07",
            lastFailure: null,
            terminationReason: null,
          },
        },
      }),
    );
    expect(progress.dispatchId).toBe("ctx_one");
    expect(progress.note).toBe("On it now");
    expect(typeof progress.noteAt).toBe("number");
    expect(progress.noteAt).toBeGreaterThan(0);
    expect(progress.status).toBe("dispatched");
    expect(() => parseWorkerProgress(JSON.stringify({ ok: true, result: {} }))).toThrow(ParseError);
  });

  test("the fetchers run exactly the read-only commands, once each", async () => {
    const calls: string[][] = [];
    const run: Runner = async (args) => {
      calls.push(args);
      if (args[1] === "work") {
        return {
          stdout: JSON.stringify({ ok: true, result: { items: [], workspaces: [] } }),
          stderr: "",
          code: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { dispatch: { id: "ctx_one", progressNote: null, progressUpdatedAt: null } },
        }),
        stderr: "",
        code: 0,
      };
    };
    await fetchBotWorkList(run, "atlas");
    await fetchWorkerProgress(run, "ctx_one");
    expect(calls).toEqual([
      ["bot", "work", "list", "--bot", "atlas", "--json"],
      ["orchestration", "worker-show", "--dispatch", "ctx_one", "--json", "--full"],
    ]);
  });

  test("an invalid dispatch id never reaches the CLI", async () => {
    let called = false;
    const run: Runner = async () => {
      called = true;
      return { stdout: "", stderr: "", code: 0 };
    };
    await expect(fetchWorkerProgress(run, "--full")).rejects.toThrow(/not valid/);
    expect(called).toBe(false);
  });
});

const itemsText = await Bun.file(new URL("../fixtures/items.json", import.meta.url)).text();
const detailText = await Bun.file(new URL("../fixtures/item-detail.json", import.meta.url)).text();

describe("fixture workers", () => {
  test("the fake fixture shows a running worker once, by its latest dispatch", () => {
    const { items } = readFixture(itemsText, Date.now());
    const item = items.find((entry) => entry.id === "itm_102");
    expect(item?.workers).toHaveLength(1);
    expect(item?.workers?.[0]).toMatchObject({
      dispatchId: "ctx_fixture_run_102",
      state: "running",
      stateLabel: "Running",
      note: "Fixing the redirect in auth.ts; the first new tests pass",
    });
    expect(typeof item?.workers?.[0]?.noteAt).toBe("number");
  });

  test("failed, unknown and finished workers stay distinct in fixture details", () => {
    const detail = readDetailFixture(detailText, "itm_301", null);
    expect(detail.workers?.map((worker) => worker.state)).toEqual([
      "failed",
      "finished",
      "unknown",
    ]);
    const failed = detail.workers?.find((worker) => worker.state === "failed");
    const unknown = detail.workers?.find((worker) => worker.state === "unknown");
    expect(failed?.reason).toBe("CI setup timed out after 120 seconds; the review never started.");
    expect(unknown?.stateLabel).toBe("State unknown");
    expect(unknown?.stateLabel).not.toBe(failed?.stateLabel);
  });

  test("self work and no-worker items read as themselves in the fixture", () => {
    const { items } = readFixture(itemsText, Date.now());
    const self = items.find((entry) => entry.id === "itm_203");
    const none = items.find((entry) => entry.id === "itm_103");
    expect(self?.workers?.[0]?.state).toBe("self");
    expect(none?.workers).toBeNull();
  });
});
