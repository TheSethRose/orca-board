import { describe, expect, test } from "bun:test";
import automationsFixture from "../fixtures/automations.json";
import { ParseError } from "../src/board";
import {
  AutomationFetchError,
  AutomationNotFoundError,
  fetchAutomationDetail,
  parseAutomationRuns,
  parseAutomationShow,
  readAutomationFixture,
} from "../src/detail";
import type { Runner } from "../src/orca";

const showStdout = (automation: Record<string, unknown> = {}) =>
  JSON.stringify({
    ok: true,
    result: {
      automation: {
        id: "atm_1",
        name: "Daily copy check",
        enabled: true,
        rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=30",
        nextRunAt: 1800050000000,
        lastRunAt: 1799990000000,
        ...automation,
      },
      owner: {},
    },
  });

const runsStdout = (runs: unknown[]) =>
  JSON.stringify({ ok: true, result: { runs, nextCursor: null } });

const failedRun = {
  id: "run_3",
  status: "failed",
  startedAt: 1799990000000,
  createdAt: 1799989999000,
  scheduledFor: 1799989800000,
  error: "The check could not read the draft page.",
};

const okRun = {
  id: "run_2",
  status: "completed",
  startedAt: 1799903600000,
  createdAt: 1799903599000,
  scheduledFor: 1799903400000,
  error: null,
};

const notFoundStdout = JSON.stringify({
  ok: false,
  error: { code: "runtime_error", message: "Automation not found." },
});

function stubRunner(replies: {
  show?: string;
  runs?: string;
  showCode?: number;
  runsCode?: number;
  stderr?: string;
}): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (args) => {
    calls.push(args);
    const isShow = args[1] === "show";
    return {
      stdout: (isShow ? replies.show : replies.runs) ?? "",
      stderr: replies.stderr ?? "",
      code: (isShow ? replies.showCode : replies.runsCode) ?? 0,
    };
  };
  return { run, calls };
}

describe("fetchAutomationDetail", () => {
  test("runs exactly the read-only show and runs commands and parses a failed latest run", async () => {
    const { run, calls } = stubRunner({
      show: showStdout(),
      runs: runsStdout([failedRun, okRun]),
    });
    const detail = await fetchAutomationDetail(run, "atm_1");
    expect(calls).toEqual([
      ["automations", "show", "--id", "atm_1", "--json"],
      ["automations", "runs", "--id", "atm_1", "--limit", "5", "--json"],
    ]);
    expect(detail.automation).toEqual({
      id: "atm_1",
      name: "Daily copy check",
      enabled: true,
      schedule: "Daily at 9:30",
      nextRunAt: 1800050000000,
      lastRunAt: 1799990000000,
    });
    expect(detail.runs).toEqual([
      { status: "failed", at: 1799990000000, error: "The check could not read the draft page." },
      { status: "completed", at: 1799903600000, error: null },
    ]);
  });

  test("a not-found show never asks for runs", async () => {
    const { run, calls } = stubRunner({ show: notFoundStdout, showCode: 1 });
    await expect(fetchAutomationDetail(run, "atm_404")).rejects.toThrow(AutomationNotFoundError);
    expect(calls).toEqual([["automations", "show", "--id", "atm_404", "--json"]]);
  });

  test("an existing automation with no runs reads as an empty list", async () => {
    const { run } = stubRunner({ show: showStdout(), runs: runsStdout([]) });
    const detail = await fetchAutomationDetail(run, "atm_1");
    expect(detail.runs).toEqual([]);
  });

  test("a CLI failure is a plain fetch error with no raw detail", async () => {
    const { run } = stubRunner({
      show: showStdout(),
      runs: "",
      runsCode: 1,
      stderr: "raw secret stderr with /home/secret/path",
    });
    const error = await fetchAutomationDetail(run, "atm_1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AutomationFetchError);
    expect((error as AutomationFetchError).stage).toBe("runs");
    expect((error as AutomationFetchError).code).toBe("cli_failed");
    expect((error as Error).message).toBe("Could not load the automation.");
    expect((error as Error).message).not.toContain("secret");
  });

  test("a non-not-found CLI error envelope never leaks its message", async () => {
    const boom = JSON.stringify({
      ok: false,
      error: { code: "runtime_error", message: "database exploded at /srv/private" },
    });
    const { run } = stubRunner({ show: boom, showCode: 1 });
    const error = await fetchAutomationDetail(run, "atm_1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AutomationFetchError);
    expect((error as AutomationFetchError).stage).toBe("show");
    expect((error as Error).message).not.toContain("database exploded");
    expect((error as Error).message).not.toContain("/srv/private");
  });

  test.each(["--help", "a b", "../x", ""])("rejects %j without running the CLI", async (id) => {
    const { run, calls } = stubRunner({ show: showStdout(), runs: runsStdout([]) });
    await expect(fetchAutomationDetail(run, id)).rejects.toThrow(AutomationFetchError);
    expect(calls).toEqual([]);
  });

  test("cancels the CLI calls when the deadline passes", async () => {
    let aborted = false;
    const run: Runner = (_args, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(Object.assign(new Error("canceled"), { code: "canceled" }));
        });
      });
    const error = await fetchAutomationDetail(run, "atm_1", { deadlineMs: 10 }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AutomationFetchError);
    expect((error as AutomationFetchError).code).toBe("timeout");
    expect(aborted).toBe(true);
  });
});

describe("parseAutomationShow schedules", () => {
  const scheduleOf = (automation: Record<string, unknown>) =>
    parseAutomationShow(showStdout(automation)).schedule;

  test("phrases an RRULE week", () => {
    expect(scheduleOf({ rrule: "FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=7;BYMINUTE=15" })).toBe(
      "Weekly on Mon, Wed at 7:15",
    );
  });

  test("phrases a cron list", () => {
    expect(scheduleOf({ rrule: "0 12,17 * * *" })).toBe("Daily at 12:00, 17:00");
  });

  test("phrases webhook triggers when there is no rrule", () => {
    expect(scheduleOf({ rrule: null, on: [{ source: "webhook", event: "call" }] })).toBe(
      "Runs on webhook call",
    );
  });

  test("reads no schedule when the reply names none", () => {
    expect(scheduleOf({ rrule: null, on: null })).toBeNull();
  });

  test("keeps an unrecognized rrule as the raw string", () => {
    expect(scheduleOf({ rrule: "FREQ=YEARLY;BYWEEKNO=20" })).toBe("Yearly");
    expect(scheduleOf({ rrule: "FREQ=SECONDLY" })).toBe("FREQ=SECONDLY");
  });

  test("reads a paused state", () => {
    expect(parseAutomationShow(showStdout({ enabled: false })).enabled).toBe(false);
  });
});

describe("parseAutomationRuns", () => {
  test("falls back through run times and reads object error messages", () => {
    const runs = parseAutomationRuns(
      runsStdout([
        {
          status: "FAILED",
          startedAt: "soon",
          createdAt: 1000,
          scheduledFor: 900,
          error: { message: "It stopped early." },
        },
        "not a run",
        { status: "completed", scheduledFor: 500 },
      ]),
    );
    expect(runs).toEqual([
      { status: "failed", at: 1000, error: "It stopped early." },
      { status: "completed", at: 500, error: null },
    ]);
  });

  test("a not-found runs reply throws AutomationNotFoundError", () => {
    expect(() => parseAutomationRuns(notFoundStdout)).toThrow(AutomationNotFoundError);
  });

  test("malformed replies throw ParseError", () => {
    expect(() => parseAutomationRuns("<html>")).toThrow(ParseError);
    expect(() => parseAutomationShow(JSON.stringify({ ok: true, result: {} }))).toThrow(ParseError);
  });
});

describe("readAutomationFixture", () => {
  const text = JSON.stringify(automationsFixture);

  test("serves the failed latest run and the no-runs automation", () => {
    const failed = readAutomationFixture(text, "fake-2");
    expect(failed.automation.schedule).toBe("Daily at 9:30");
    expect(failed.runs[0]).toEqual({
      status: "failed",
      at: 1799990000000,
      error: "The check could not read the draft page.",
    });
    const quiet = readAutomationFixture(text, "fake-quiet");
    expect(quiet.automation.schedule).toBe("Monthly on day 1 at 7:00");
    expect(quiet.runs).toEqual([]);
  });

  test("an id with no fixture entry is not found", () => {
    expect(() => readAutomationFixture(text, "fake-missing")).toThrow(AutomationNotFoundError);
  });
});
