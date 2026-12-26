import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 46_000 + Math.floor(Math.random() * 1_000);
/** Longer than the 2s worker read, so its note still lands on a cached reply. */
const CACHE_MS = 2_500;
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

beforeAll(async () => {
  stubDir = await mkdtemp(join(tmpdir(), "orca-board-worker-paint-"));
  const write = (name: string, value: unknown) =>
    writeFile(join(stubDir, name), JSON.stringify(value));
  await write("bots.json", { ok: true, result: { bots: [{ name: "atlas" }, { name: "nova" }] } });
  const stubItem = {
    uid: "itm_stub1",
    number: 1,
    owner: { botId: "bot_atlas", name: "atlas" },
    assignee: { kind: "bot", botId: "bot_atlas", name: "atlas" },
    title: "Stub running item",
    status: "in_progress",
    links: [
      {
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
      },
    ],
    lastActivityAt: 1_797_758_600_000,
    createdAt: 1_797_750_000_000,
    updatedAt: 1_797_758_600_000,
    closedAt: null,
  };
  await write("items-atlas.json", { ok: true, result: { items: [stubItem] } });
  await write("items-nova.json", { ok: true, result: { items: [] } });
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
        progressNote: "Delayed stub note",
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
  // The worker-show read is deliberately slow (2s); everything else answers at once.
  const script = `#!/bin/sh
dir=$(dirname "$0")
if [ "$1 $2" = "bot list" ]; then cat "$dir/bots.json"; exit 0; fi
if [ "$1" = "orchestration" ]; then sleep 2; cat "$dir/progress.json"; exit 0; fi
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
  env.ORCA_BOARD_CACHE_MS = String(CACHE_MS);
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

describe("paint-first worker enrichment", () => {
  test("the board payload arrives without waiting for a delayed worker read", async () => {
    const started = Date.now();
    const first = JSON.parse((await get("/api/items")).body);
    const elapsed = Date.now() - started;
    expect(first.ok).toBe(true);
    // The stubbed worker-show sleeps 2s; a blocking enrichment would hold this read
    // past that. Paint-first serves the link-derived summary immediately instead.
    expect(elapsed).toBeLessThan(1_500);
    const item = first.items.find((entry: { id: string }) => entry.id === "itm_stub1");
    expect(item.workers[0]).toMatchObject({ dispatchId: "ctx_stub_run", state: "running" });
    expect(item.workers[0].note).toBeNull();

    // The delayed enrichment still lands afterwards on the cached body.
    const deadline = Date.now() + 10_000;
    let landed = false;
    while (Date.now() < deadline && !landed) {
      const body = JSON.parse((await get("/api/items")).body);
      landed =
        body.items.find((entry: { id: string }) => entry.id === "itm_stub1")?.workers?.[0]?.note ===
        "Delayed stub note";
      if (!landed) await Bun.sleep(150);
    }
    expect(landed).toBe(true);

    // Past the items cache window, the next poll's first payload already carries
    // the landed note (retained enrichment), before the delayed re-read lands again.
    await Bun.sleep(CACHE_MS + 100);
    const afterWindow = JSON.parse((await get("/api/items")).body);
    expect(
      afterWindow.items.find((entry: { id: string }) => entry.id === "itm_stub1")?.workers?.[0]
        ?.note,
    ).toBe("Delayed stub note");
  }, 20_000);

  test("the detail payload arrives without waiting for a delayed worker read", async () => {
    const started = Date.now();
    const { item } = JSON.parse((await get("/api/items/itm_stub1")).body);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(item.workers[0]).toMatchObject({ dispatchId: "ctx_stub_run", state: "running" });

    // Enrichment lands on the cached detail; past the detail cache window a fresh
    // read still shows the landed note on its first response (retention).
    const deadline = Date.now() + 10_000;
    let landed = false;
    while (Date.now() < deadline && !landed) {
      const body = JSON.parse((await get("/api/items/itm_stub1")).body);
      landed = body.item?.workers?.[0]?.note === "Delayed stub note";
      if (!landed) await Bun.sleep(150);
    }
    expect(landed).toBe(true);
    await Bun.sleep(CACHE_MS + 100);
    const fresh = JSON.parse((await get("/api/items/itm_stub1")).body);
    expect(fresh.item.workers[0].note).toBe("Delayed stub note");
  }, 20_000);
});
