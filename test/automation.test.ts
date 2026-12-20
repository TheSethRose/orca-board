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
  error: "Error: launch exploded at /srv/private/agent (raw exception text)",
  errorCode: "agentNeverStarted",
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
      { status: "failed", at: 1799990000000, error: "The run could not start." },
      { status: "completed", at: 1799903600000, error: null },
    ]);
    expect(detail.runs[0]?.error).not.toContain("exploded");
    expect(detail.runs[0]?.error).not.toContain("/srv/private");
  });

  test("a not-found show never asks for runs", async () => {
    const { run, calls } = stubRunner({ show: notFoundStdout, showCode: 1 });
    await expect(fetchAutomationDetail(run, "atm_404")).rejects.toThrow(AutomationNotFoundError);
    expect(calls).toEqual([["automations", "show", "--id", "atm_404", "--json"]]);
  });

  test("a socket-style not-found message is a generic failure, not a missing automation", async () => {
    const socket = JSON.stringify({
      ok: false,
      error: { code: "runtime_error", message: "connect ENOENT /tmp/orca.sock: socket not found" },
    });
    const { run } = stubRunner({ show: socket, showCode: 1 });
    const error = await fetchAutomationDetail(run, "atm_1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AutomationFetchError);
    expect((error as AutomationFetchError).stage).toBe("show");
    expect((error as Error).message).not.toContain("socket");
    expect(() => parseAutomationShow(socket)).toThrow(ParseError);
    expect(() => parseAutomationShow(socket)).not.toThrow(AutomationNotFoundError);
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

  test("restricted hourly cron is custom, not plain hourly", () => {
    expect(scheduleOf({ rrule: "30 * * * 1" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "0 9-17 * * *" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "30 9 * * 1-5" })).toBe("Custom schedule");
  });

  test("a valid RRULE constraint the phrasing cannot express is custom", () => {
    expect(scheduleOf({ rrule: "FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=7" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "FREQ=DAILY;BYHOUR=25" })).toBe("Custom schedule");
  });

  test("phrases webhook triggers when there is no rrule", () => {
    expect(scheduleOf({ rrule: null, on: [{ source: "webhook", event: "call" }] })).toBe(
      "Runs on webhook call",
    );
  });

  test("reads no schedule when the reply names none", () => {
    expect(scheduleOf({ rrule: null, on: null })).toBeNull();
  });

  test("labels unrecognized rules generically, not as plain recurring schedules", () => {
    expect(scheduleOf({ rrule: "FREQ=YEARLY;BYWEEKNO=20" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "FREQ=SECONDLY" })).toBe("Custom schedule");
  });

  test("a by-month-day part on a daily rule is not labelled plain daily", () => {
    expect(scheduleOf({ rrule: "FREQ=DAILY;BYMONTHDAY=15;BYHOUR=9;BYMINUTE=30" })).toBe(
      "Custom schedule",
    );
    expect(scheduleOf({ rrule: "FREQ=WEEKLY;BYMONTHDAY=15;BYDAY=MO" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "FREQ=MONTHLY;BYDAY=MO" })).toBe("Custom schedule");
  });

  test("an end count beyond one occurrence is custom, not plain recurring", () => {
    expect(scheduleOf({ rrule: "FREQ=DAILY;COUNT=3;BYHOUR=9" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "FREQ=WEEKLY;UNTIL=20271231T000000Z;BYDAY=MO" })).toBe(
      "Custom schedule",
    );
  });

  test("a one-time COUNT=1 rule reads with its single date and time", () => {
    expect(
      scheduleOf({
        rrule: "FREQ=DAILY;COUNT=1",
        dtstart: 1799990000000,
        nextRunAt: null,
        timezone: "UTC",
      }),
    ).toBe("Once on Jan 15, 2027 at 5:13");
  });

  test("empty rule parts are malformed, never ignored", () => {
    expect(scheduleOf({ rrule: "FREQ=DAILY;BYHOUR=9;" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "FREQ=DAILY;;BYHOUR=9" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: ";FREQ=DAILY;BYHOUR=9" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "FREQ=WEEKLY;BYDAY=MO;INTERVAL=" })).toBe("Custom schedule");
  });

  test("an invalid frequency combination is custom even with COUNT=1", () => {
    expect(
      scheduleOf({
        rrule: "FREQ=WEEKLY;COUNT=1;BYMONTHDAY=15;BYDAY=MO",
        dtstart: 1700000000000,
        nextRunAt: 1799990000000,
        timezone: "UTC",
      }),
    ).toBe("Custom schedule");
    expect(
      scheduleOf({
        rrule: "FREQ=HOURLY;COUNT=1;BYMINUTE=30",
        dtstart: 1799990000000,
        timezone: "UTC",
      }),
    ).toBe("Custom schedule");
  });

  test("malformed one-time rules are custom, not one-time labels", () => {
    expect(
      scheduleOf({
        rrule: "FREQ=DAILY;COUNT=1;INTERVAL=1,2",
        dtstart: 1799990000000,
        timezone: "UTC",
      }),
    ).toBe("Custom schedule");
    expect(
      scheduleOf({ rrule: "FREQ=DAILY;COUNT=1;BYDAY=", dtstart: 1799990000000, timezone: "UTC" }),
    ).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "COUNT=1", dtstart: 1799990000000, timezone: "UTC" })).toBe(
      "Custom schedule",
    );
  });

  test("a list-valued, zero, or empty interval is custom", () => {
    expect(scheduleOf({ rrule: "FREQ=DAILY;INTERVAL=1,2;BYHOUR=9" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "FREQ=DAILY;INTERVAL=0;BYHOUR=9" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "FREQ=DAILY;INTERVAL=;BYHOUR=9" })).toBe("Custom schedule");
  });

  test("an empty BYDAY value or empty token is custom", () => {
    expect(scheduleOf({ rrule: "FREQ=WEEKLY;BYDAY=" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "FREQ=WEEKLY;BYDAY=MO,;BYHOUR=9" })).toBe("Custom schedule");
    expect(scheduleOf({ rrule: "FREQ=WEEKLY;BYDAY=,MO;BYHOUR=9" })).toBe("Custom schedule");
  });

  test("BYMINUTE without BYHOUR is custom, not silently dropped", () => {
    expect(scheduleOf({ rrule: "FREQ=DAILY;BYMINUTE=30" })).toBe("Custom schedule");
    expect(
      scheduleOf({
        rrule: "FREQ=DAILY;COUNT=1;BYMINUTE=30",
        dtstart: 1799990000000,
        timezone: "UTC",
      }),
    ).toBe("Custom schedule");
  });

  test("a one-time COUNT=1 rule prefers the known next occurrence over a past start", () => {
    expect(
      scheduleOf({
        rrule: "FREQ=DAILY;COUNT=1",
        dtstart: 1700000000000,
        nextRunAt: 1799990000000,
        timezone: "UTC",
      }),
    ).toBe("Once on Jan 15, 2027 at 5:13");
  });

  test("a once wait reads with its deadline date and time", () => {
    expect(scheduleOf({ rrule: null, once: { by: 1799990000000 }, timezone: "UTC" })).toBe(
      "Once on Jan 15, 2027 at 5:13",
    );
  });

  test("a start-time-only schedule reads as one-time, not recurring", () => {
    expect(scheduleOf({ rrule: null, on: null, dtstart: 1799990000000, timezone: "UTC" })).toBe(
      "Once on Jan 15, 2027 at 5:13",
    );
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
      { status: "failed", at: 1000, error: "The run failed." },
      { status: "completed", at: 500, error: null },
    ]);
  });

  test("a known error code surfaces only its fixed summary, never the raw text", () => {
    const runs = parseAutomationRuns(
      runsStdout([
        {
          status: "failed",
          startedAt: 1000,
          error: "Error: spawn /srv/private/agent ENOENT\n at launch (x.js:1:1)",
          errorCode: "agentNeverStarted",
        },
      ]),
    );
    expect(runs[0]?.error).toBe("The run could not start.");
    expect(runs[0]?.error).not.toContain("spawn");
    expect(runs[0]?.error).not.toContain("/srv/private");
  });

  test("an unknown error code surfaces only the generic fallback", () => {
    const runs = parseAutomationRuns(
      runsStdout([
        {
          status: "failed",
          startedAt: 1000,
          error: "raw boom with /srv/private/path",
          errorCode: "somethingNew",
        },
      ]),
    );
    expect(runs[0]?.error).toBe("The run failed.");
    expect(runs[0]?.error).not.toContain("raw boom");
  });

  test.each(["toString", "constructor", "__proto__"])(
    "inherited property name %s as a code yields only the generic sentence",
    (code) => {
      const runs = parseAutomationRuns(
        runsStdout([{ status: "failed", startedAt: 1000, error: "raw boom", errorCode: code }]),
      );
      expect(runs[0]?.error).toBe("The run failed.");
      expect(runs[0]?.error).not.toContain("function");
      expect(runs[0]?.error).not.toContain("Object");
      expect(runs[0]?.error).not.toContain("raw boom");
    },
  );

  test("error text with no code surfaces only the generic fallback", () => {
    const runs = parseAutomationRuns(
      runsStdout([{ status: "failed", startedAt: 1000, error: "raw boom" }]),
    );
    expect(runs[0]?.error).toBe("The run failed.");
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
      error: "The run could not start.",
    });
    expect(failed.runs[0]?.error).not.toContain("fake launch text");
    const quiet = readAutomationFixture(text, "fake-quiet");
    expect(quiet.automation.schedule).toBe("Monthly on day 1 at 7:00");
    expect(quiet.runs).toEqual([]);
  });

  test("an id with no fixture entry is not found", () => {
    expect(() => readAutomationFixture(text, "fake-missing")).toThrow(AutomationNotFoundError);
  });
});
