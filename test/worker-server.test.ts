import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 45_000 + Math.floor(Math.random() * 1_000);
let server: ReturnType<typeof Bun.spawn>;
let stubDir: string;

/** GET with an exact Host header (fetch would rewrite it). */
function get(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: PORT, path, headers: { host: `127.0.0.1:${PORT}` } },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function callLines(): Promise<string[]> {
  const text = await readFile(join(stubDir, "calls.log"), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean);
}

const countCalls = (lines: string[], prefix: string) =>
  lines.filter((line) => line.startsWith(prefix)).length;

beforeAll(async () => {
  stubDir = await mkdtemp(join(tmpdir(), "orca-board-worker-stub-"));
  const write = (name: string, value: unknown) =>
    writeFile(join(stubDir, name), JSON.stringify(value));
  await write("bots.json", { ok: true, result: { bots: [{ name: "atlas" }, { name: "nova" }] } });
  const dispatch = {
    kind: "dispatch",
    ref: "ctx_stub_orig",
    latest: "ctx_stub_run",
    title: "Stub work",
    state: "working",
    agent: null,
    host: null,
    startedAt: 1_797_758_000_000,
    settledAt: null,
    report: null,
    reason: null,
    pr: null,
  };
  const stubItem = {
    uid: "itm_stub1",
    number: 1,
    owner: { botId: "bot_atlas", name: "atlas" },
    assignee: { kind: "bot", botId: "bot_atlas", name: "atlas" },
    title: "Stub running item",
    status: "in_progress",
    links: [dispatch],
    lastActivityAt: 1_797_758_600_000,
    createdAt: 1_797_750_000_000,
    updatedAt: 1_797_758_600_000,
    closedAt: null,
  };
  await write("items-atlas.json", { ok: true, result: { items: [stubItem] } });
  await write("items-nova.json", {
    ok: true,
    result: {
      items: [
        {
          uid: "itm_stub3",
          number: 3,
          owner: { botId: "bot_nova", name: "nova" },
          assignee: { kind: "bot", botId: "bot_nova", name: "nova" },
          title: "Stub planned item",
          status: "planned",
          links: [],
          lastActivityAt: 1_797_758_000_000,
          createdAt: 1_797_750_000_000,
          updatedAt: 1_797_758_000_000,
          closedAt: null,
        },
      ],
    },
  });
  await write("work-atlas.json", {
    ok: true,
    result: {
      botName: "atlas",
      items: [
        {
          dispatchId: "ctx_stub_run",
          state: "working",
          agent: "opencode",
          title: "Stub work",
          startedAt: 1_797_758_000_000,
          pr: null,
          workspace: "stub-ws",
          source: { source: "app", title: "Home" },
          server: null,
          id: "stub-row",
        },
      ],
      workspaces: [],
    },
  });
  await write("work-nova.json", {
    ok: true,
    result: { botName: "nova", items: [], workspaces: [] },
  });
  await write("progress.json", {
    ok: true,
    result: {
      dispatch: {
        id: "ctx_stub_run",
        status: "dispatched",
        progressNote: "Stub progress note",
        progressUpdatedAt: "2026-12-20 09:23:07",
        retryOfDispatchId: null,
        followUpOf: null,
        failureCount: 0,
        lastFailure: null,
        terminationReason: null,
      },
    },
  });
  await write("detail.json", {
    ok: true,
    result: {
      item: stubItem,
      events: [
        {
          id: "e1",
          kind: "made",
          actor: { kind: "bot", botId: "bot_atlas", chatId: "fake" },
          data: { title: "Stub running item", status: "in_progress" },
          at: 1_797_750_000_000,
        },
      ],
    },
  });
  const script = `#!/bin/sh
dir=$(dirname "$0")
printf '%s\\n' "$*" >> "$dir/calls.log"
if [ "$1 $2" = "bot list" ]; then cat "$dir/bots.json"; exit 0; fi
if [ "$1" = "orchestration" ]; then cat "$dir/progress.json"; exit 0; fi
if [ "$1 $2" = "bot work" ]; then
  case "$*" in *"--bot atlas"*) cat "$dir/work-atlas.json" ;; *"--bot nova"*) cat "$dir/work-nova.json" ;; *) echo '{"ok":true,"result":{"items":[],"workspaces":[]}}' ;; esac
  exit 0
fi
if [ "$1 $2 $3" = "bot item list" ]; then
  case "$*" in *"--bot atlas"*) cat "$dir/items-atlas.json" ;; *"--bot nova"*) cat "$dir/items-nova.json" ;; *) echo '{"ok":true,"result":{"items":[]}}' ;; esac
  exit 0
fi
if [ "$1 $2 $3" = "bot item show" ]; then cat "$dir/detail.json"; exit 0; fi
echo "stub: no canned reply for $*" >&2
exit 1
`;
  const scriptPath = join(stubDir, "fake-orca.sh");
  await writeFile(scriptPath, script);
  await chmod(scriptPath, 0o755);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "ORCA_BOARD_FIXTURE") env[key] = value;
  }
  env.PORT = String(PORT);
  env.ORCA_CLI = scriptPath;
  server = Bun.spawn(["bun", "src/server.ts"], { env, stdout: "pipe", stderr: "inherit" });
  const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("orca-board on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
});

afterAll(async () => {
  server.kill();
  await rm(stubDir, { recursive: true, force: true });
});

describe("worker data through the load cycle", () => {
  test("one work read per bot and one progress read serve the board, cached", async () => {
    const first = JSON.parse((await get("/api/items")).body);
    expect(first.ok).toBe(true);
    const item = first.items.find((entry: { id: string }) => entry.id === "itm_stub1");
    expect(item.workers).toHaveLength(1);
    expect(item.workers[0]).toMatchObject({
      dispatchId: "ctx_stub_run",
      state: "running",
      agent: "opencode",
      note: "Stub progress note",
    });
    expect(typeof item.workers[0].noteAt).toBe("number");
    const planned = first.items.find((entry: { id: string }) => entry.id === "itm_stub3");
    expect(planned.workers).toBeNull();

    // A second read inside the cache window makes no new CLI calls at all.
    const second = JSON.parse((await get("/api/items")).body);
    expect(
      second.items.find((entry: { id: string }) => entry.id === "itm_stub1").workers[0].note,
    ).toBe("Stub progress note");
    const lines = await callLines();
    expect(countCalls(lines, "bot work list --bot atlas")).toBe(1);
    expect(countCalls(lines, "bot work list --bot nova")).toBe(1);
    expect(countCalls(lines, "orchestration worker-show")).toBe(1);
    expect(lines.some((line) => line.includes("ctx_stub_run"))).toBe(true);
  });

  test("details enrich the same worker without a fan-out", async () => {
    const { item } = JSON.parse((await get("/api/items/itm_stub1")).body);
    expect(item.workers[0]).toMatchObject({
      dispatchId: "ctx_stub_run",
      state: "running",
      note: "Stub progress note",
    });
    const lines = await callLines();
    // Board cycle plus this detail: still one progress read per load, never per row.
    expect(countCalls(lines, "orchestration worker-show")).toBe(2);
    expect(countCalls(lines, "bot work list --bot atlas")).toBe(2);
  });
});
