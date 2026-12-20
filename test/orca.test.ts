import { describe, expect, test } from "bun:test";
import { fetchAllItems, type Runner, spawnRunner } from "../src/orca";

const page = (botName: string, ids: string[], nextCursor?: string) =>
  JSON.stringify({
    ok: true,
    result: {
      botName,
      items: ids.map((uid) => ({ uid, status: "planned", owner: { name: botName } })),
      ...(nextCursor ? { nextCursor } : {}),
    },
  });

function fakeRunner(responses: Record<string, string>): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (args) => {
    calls.push(args);
    const key = args.join(" ");
    const stdout = responses[key];
    if (stdout === undefined) return { stdout: "", stderr: `no fake for ${key}`, code: 1 };
    return { stdout, stderr: "", code: 0 };
  };
  return { run, calls };
}

const botList = JSON.stringify({
  ok: true,
  result: { bots: [{ name: "atlas" }, { name: "nova" }] },
});
const list = "bot item list --everyone --all --json --limit 100 --bot";

describe("fetchAllItems", () => {
  test("lists every bot, follows cursors, and merges all pages", async () => {
    const { run, calls } = fakeRunner({
      "bot list --json": botList,
      [`${list} atlas`]: page("atlas", ["a1", "a2"], "c2"),
      [`${list} atlas --cursor c2`]: page("atlas", ["a3"]),
      [`${list} nova`]: page("nova", ["n1"]),
    });
    const { items, warning } = await fetchAllItems(run);
    expect(items.map((i) => i.id).sort()).toEqual(["a1", "a2", "a3", "n1"]);
    expect(warning).toBeNull();
    expect(
      calls.every(
        (args) => !args.some((a) => /^(add|set|done|cancel|link|reassign|comment)$/.test(a)),
      ),
    ).toBe(true);
  });

  test("fails with the CLI's message when a call exits non-zero", async () => {
    const { run } = fakeRunner({
      "bot list --json": botList,
      [`${list} atlas`]: page("atlas", []),
    });
    await expect(fetchAllItems(run)).rejects.toThrow(/nova/);
  });

  test("stops when a cursor repeats and reports the read as incomplete", async () => {
    const { run, calls } = fakeRunner({
      "bot list --json": JSON.stringify({ ok: true, result: { bots: [{ name: "atlas" }] } }),
      [`${list} atlas`]: page("atlas", ["a1"], "same"),
      [`${list} atlas --cursor same`]: page("atlas", ["a2"], "same"),
    });
    const { items, warning, partialBots } = await fetchAllItems(run);
    expect(items.map((i) => i.id)).toEqual(["a1", "a2"]);
    expect(calls).toHaveLength(3);
    expect(warning).toMatch(/atlas/);
    expect(warning).toMatch(/repeated a page cursor/);
    // The partial bot is carried for coverage poisoning, named exactly.
    expect(partialBots).toEqual(["atlas"]);
  });

  test("clean paging reports no partial bots", async () => {
    const { run } = fakeRunner({
      "bot list --json": botList,
      [`${list} atlas`]: page("atlas", ["a1"], "c2"),
      [`${list} atlas --cursor c2`]: page("atlas", ["a2"]),
      [`${list} nova`]: page("nova", ["n1"]),
    });
    const { partialBots } = await fetchAllItems(run);
    expect(partialBots).toEqual([]);
  });

  test("reports unreadable rows together with an early stop", async () => {
    const bad = (botName: string, nextCursor?: string) =>
      JSON.stringify({
        ok: true,
        result: {
          items: [{ uid: `${botName}1`, status: "planned" }, { uid: "no-status" }, null],
          ...(nextCursor ? { nextCursor } : {}),
        },
      });
    const { run } = fakeRunner({
      "bot list --json": botList,
      [`${list} atlas`]: bad("atlas", "same"),
      [`${list} atlas --cursor same`]: page("atlas", ["a2"], "same"),
      [`${list} nova`]: bad("nova"),
    });
    const { items, warning, partialBots } = await fetchAllItems(run);
    expect(items.map((i) => i.id).sort()).toEqual(["a2", "atlas1", "nova1"]);
    expect(warning).toBe(
      "4 items could not be read. Some items may be missing (atlas: the CLI repeated a page cursor).",
    );
    // Skipped rows poison their bot too: atlas skipped rows and stopped early,
    // nova skipped an unreadable row, so both names are carried.
    expect(partialBots).toEqual(["atlas", "nova"]);
  });

  test("reports a single unreadable row in the singular", async () => {
    const { run } = fakeRunner({
      "bot list --json": JSON.stringify({ ok: true, result: { bots: [{ name: "atlas" }] } }),
      [`${list} atlas`]: JSON.stringify({ ok: true, result: { items: [{ uid: "x" }] } }),
    });
    expect((await fetchAllItems(run)).warning).toBe("1 item could not be read.");
  });

  test("stops at the page cap and reports the read as incomplete", async () => {
    const calls: string[][] = [];
    const run: Runner = async (args) => {
      calls.push(args);
      if (args[1] === "list") {
        return {
          stdout: JSON.stringify({ ok: true, result: { bots: [{ name: "atlas" }] } }),
          stderr: "",
          code: 0,
        };
      }
      const n = calls.length;
      return { stdout: page("atlas", [`a${n}`], `c${n}`), stderr: "", code: 0 };
    };
    const { items, warning } = await fetchAllItems(run);
    expect(items).toHaveLength(50);
    expect(warning).toMatch(/atlas/);
    expect(warning).toMatch(/50 pages/);
  });
});

describe("when one bot's read fails", () => {
  test("aborts the other reads and waits for them before failing", async () => {
    let atlasSignal: AbortSignal | undefined;
    let atlasSettled = false;
    const run: Runner = async (args, signal) => {
      if (args[1] === "list") return { stdout: botList, stderr: "", code: 0 };
      if (args.at(-1) === "nova") return { stdout: "", stderr: "nova broke", code: 1 };
      atlasSignal = signal;
      // A slow read that only ends when it is aborted.
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
      await Bun.sleep(20);
      atlasSettled = true;
      throw new Error("aborted");
    };
    await expect(fetchAllItems(run)).rejects.toThrow(/nova broke/);
    expect(atlasSignal?.aborted).toBe(true);
    expect(atlasSettled).toBe(true);
  });
});

describe("the whole-read deadline", () => {
  /** A read that only ends when it is aborted, and records that it settled. */
  const hang = (settled: string[], name: string, signal?: AbortSignal) =>
    new Promise<never>((_, reject) =>
      signal?.addEventListener("abort", () => {
        settled.push(name);
        reject(new Error("The Orca CLI read was canceled."));
      }),
    );

  test("aborts every pending page read and fails with a clear error", async () => {
    const settled: string[] = [];
    const run: Runner = async (args, signal) => {
      if (args[1] === "list") return { stdout: botList, stderr: "", code: 0 };
      return hang(settled, String(args.at(-1)), signal);
    };
    const started = Date.now();
    await expect(fetchAllItems(run, { deadlineMs: 50 })).rejects.toThrow(
      "The Orca CLI read did not finish within 0.05s.",
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(settled.sort()).toEqual(["atlas", "nova"]);
  });

  test("covers the bot list too", async () => {
    const settled: string[] = [];
    const run: Runner = async (_args, signal) => hang(settled, "bot list", signal);
    await expect(fetchAllItems(run, { deadlineMs: 50 })).rejects.toThrow(/did not finish/);
    expect(settled).toEqual(["bot list"]);
  });

  test("counts slow pages against one budget for the whole read", async () => {
    const { run: fast } = fakeRunner({
      "bot list --json": JSON.stringify({ ok: true, result: { bots: [{ name: "atlas" }] } }),
      [`${list} atlas`]: page("atlas", ["a1"], "c2"),
      [`${list} atlas --cursor c2`]: page("atlas", ["a2"], "c3"),
      [`${list} atlas --cursor c3`]: page("atlas", ["a3"]),
    });
    // Each call is under the deadline on its own; together they are not.
    const slow: Runner = async (args, signal) => {
      await Bun.sleep(40);
      signal?.throwIfAborted();
      return fast(args, signal);
    };
    await expect(fetchAllItems(slow, { deadlineMs: 100 })).rejects.toThrow(/did not finish/);
  });
});

describe("spawnRunner", () => {
  test("kills the CLI process when the read is aborted", async () => {
    const run = spawnRunner("sleep", 10_000);
    const controller = new AbortController();
    const started = Date.now();
    const pending = run(["29.71"], controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toThrow(/canceled/);
    expect(Date.now() - started).toBeLessThan(2_000);
    const leftover = Bun.spawnSync(["pgrep", "-f", "^sleep 29.71$"]).stdout.toString().trim();
    expect(leftover).toBe("");
  });

  test("does not start the CLI when the read was already aborted", async () => {
    const run = spawnRunner("sleep", 10_000);
    await expect(run(["30"], AbortSignal.abort())).rejects.toThrow(/canceled/);
  });
});
