import { describe, expect, test } from "bun:test";
import fixture from "../fixtures/item-detail.json";
import { ItemNotFoundError } from "../src/detail";
import { CliError, fetchItemDetail, type Runner } from "../src/orca";

function fakeRunner(stdout: string, code = 0): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (args) => {
    calls.push(args);
    return { stdout, stderr: code ? "fake failure" : "", code };
  };
  return { run, calls };
}

describe("fetchItemDetail", () => {
  test("runs exactly the read-only show command and parses the reply", async () => {
    const { run, calls } = fakeRunner(JSON.stringify(fixture.itm_101));
    const item = await fetchItemDetail(run, "itm_101");
    expect(item.id).toBe("itm_101");
    expect(calls).toEqual([["bot", "item", "show", "--id", "itm_101", "--json"]]);
  });

  test.each(["--help", "a b", "../x", ""])("rejects %j without running the CLI", async (uid) => {
    const { run, calls } = fakeRunner("{}");
    await expect(fetchItemDetail(run, uid)).rejects.toThrow(CliError);
    expect(calls).toEqual([]);
  });

  test("a not-found reply on a non-zero exit throws ItemNotFoundError", async () => {
    const reply = JSON.stringify({
      ok: false,
      error: { code: "not_found", message: "No such item." },
    });
    const { run } = fakeRunner(reply, 1);
    await expect(fetchItemDetail(run, "itm_404")).rejects.toThrow(ItemNotFoundError);
  });

  test("a non-zero exit with no output reports stderr", async () => {
    const { run } = fakeRunner("", 2);
    await expect(fetchItemDetail(run, "itm_1")).rejects.toThrow(/fake failure/);
  });

  test("cancels the CLI call when the deadline passes", async () => {
    let aborted = false;
    const run: Runner = (_args, signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new CliError("canceled"));
        });
      });
    await expect(fetchItemDetail(run, "itm_1", { deadlineMs: 10 })).rejects.toThrow(/within/);
    expect(aborted).toBe(true);
  });
});
