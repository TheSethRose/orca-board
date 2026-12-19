import { describe, expect, test } from "bun:test";
import { fetchAllItems, type Runner } from "../src/orca";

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
    const items = await fetchAllItems(run);
    expect(items.map((i) => i.id).sort()).toEqual(["a1", "a2", "a3", "n1"]);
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

  test("stops when a cursor repeats instead of looping forever", async () => {
    const { run, calls } = fakeRunner({
      "bot list --json": JSON.stringify({ ok: true, result: { bots: [{ name: "atlas" }] } }),
      [`${list} atlas`]: page("atlas", ["a1"], "same"),
      [`${list} atlas --cursor same`]: page("atlas", ["a2"], "same"),
    });
    const items = await fetchAllItems(run);
    expect(items.map((i) => i.id)).toEqual(["a1", "a2"]);
    expect(calls).toHaveLength(3);
  });
});
