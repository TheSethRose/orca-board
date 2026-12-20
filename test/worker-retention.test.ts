import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 47_000 + Math.floor(Math.random() * 1_000);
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

const link = (over: Record<string, unknown>) => ({
  kind: "dispatch",
  ref: "ctx_stub_orig",
  latest: "ctx_stub_run",
  title: "Stub work",
  state: "working",
  agent: "opencode",
  host: null,
  startedAt: 1_797_758_000_000,
  settledAt: null,
  report: null,
  reason: null,
  pr: null,
  ...over,
});

const itemsPage = (dispatchLink: Record<string, unknown>) =>
  JSON.stringify({
    ok: true,
    result: {
      items: [
        {
          uid: "itm_stub1",
          number: 1,
          owner: { botId: "bot_atlas", name: "atlas" },
          assignee: { kind: "bot", botId: "bot_atlas", name: "atlas" },
          title: "Stub retained item",
          status: "in_progress",
          links: [dispatchLink],
          lastActivityAt: 1_797_758_600_000,
          createdAt: 1_797_750_000_000,
          updatedAt: 1_797_758_600_000,
          closedAt: null,
        },
      ],
    },
  });

async function boardWorker(): Promise<{
  state?: string;
  reason?: string | null;
  note?: string | null;
}> {
  const body = JSON.parse((await get("/api/items")).body);
  return body.items.find((entry: { id: string }) => entry.id === "itm_stub1")?.workers?.[0] ?? {};
}

beforeAll(async () => {
  stubDir = await mkdtemp(join(tmpdir(), "orca-board-worker-retention-"));
  const write = (name: string, value: string) => writeFile(join(stubDir, name), value);
  await write("bots.json", JSON.stringify({ ok: true, result: { bots: [{ name: "atlas" }] } }));
  await write("items-atlas.json", itemsPage(link({})));
  await write(
    "work-atlas.json",
    JSON.stringify({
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
    }),
  );
  await write(
    "progress.json",
    JSON.stringify({
      ok: true,
      result: {
        dispatch: {
          id: "ctx_stub_run",
          status: "dispatched",
          progressNote: "Retained note",
          progressUpdatedAt: "2026-12-20 09:23:07",
          retryOfDispatchId: null,
          followUpOf: null,
          failureCount: 0,
          lastFailure: null,
          terminationReason: null,
        },
      },
    }),
  );
  const script = `#!/bin/sh
dir=$(dirname "$0")
printf '%s\\n' "$*" >> "$dir/calls.log"
if [ "$1 $2" = "bot list" ]; then cat "$dir/bots.json"; exit 0; fi
if [ "$1" = "orchestration" ]; then cat "$dir/progress.json"; exit 0; fi
if [ "$1 $2 $3" = "bot item show" ]; then cat "$dir/detail.json"; exit 0; fi
if [ "$1 $2" = "bot work" ]; then cat "$dir/work-atlas.json"; exit 0; fi
if [ "$1 $2 $3" = "bot item list" ]; then cat "$dir/items-atlas.json"; exit 0; fi
echo "stub: no canned reply for $*" >&2
exit 1
`;
  await write(
    "detail.json",
    JSON.stringify({
      ok: true,
      result: {
        item: {
          uid: "itm_stub1",
          number: 1,
          owner: { botId: "bot_atlas", name: "atlas" },
          assignee: { kind: "bot", botId: "bot_atlas", name: "atlas" },
          title: "Stub retained item",
          status: "in_progress",
          links: [link({ reason: "Link failure reason" })],
          lastActivityAt: 1_797_758_600_000,
          createdAt: 1_797_750_000_000,
          updatedAt: 1_797_758_600_000,
          closedAt: null,
        },
        events: [
          {
            id: "e1",
            kind: "made",
            actor: { kind: "bot", botId: "bot_atlas", chatId: "fake" },
            data: { title: "Stub retained item", status: "in_progress" },
            at: 1_797_750_000_000,
          },
        ],
      },
    }),
  );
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

describe("retained worker enrichment precedence", () => {
  test("fresh link outcome wins over a retained Running snapshot; note still fills", async () => {
    const started = Date.now();
    // Phase A: running link, enrichment lands a note and retention snapshots it.
    let worker = await boardWorker();
    const deadline = Date.now() + 8_000;
    while (worker.note !== "Retained note" && Date.now() < deadline) {
      await Bun.sleep(150);
      worker = await boardWorker();
    }
    expect(worker).toMatchObject({ state: "running", note: "Retained note" });

    // Phase B: the list now says this dispatch failed, with its reason. Past the 5s
    // cache window, the first fresh payload must show the fresh outcome, not the
    // retained Running snapshot, while the retained note still fills the note field
    // the fresh link does not carry.
    await writeFile(
      join(stubDir, "items-atlas.json"),
      itemsPage(
        link({
          state: "failed",
          settledAt: 1_797_759_000_000,
          reason: "Fresh link failure",
        }),
      ),
    );
    const waitMs = 5_600 - (Date.now() - started);
    if (waitMs > 0) await Bun.sleep(waitMs);
    worker = await boardWorker();
    expect(worker).toMatchObject({
      state: "failed",
      reason: "Fresh link failure",
      note: "Retained note",
    });

    // Phase C: a Running link that carries a reason, with the matching worker-show
    // returning failed WITHOUT reason text. Enrichment only fetches running
    // dispatches, so the show genuinely runs here: it must flip the card (and the
    // detail) to Failed while the link's reason stands.
    const showsBefore = (await readFile(join(stubDir, "calls.log"), "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line.includes("worker-show")).length;
    await writeFile(
      join(stubDir, "items-atlas.json"),
      itemsPage(link({ reason: "Link failure reason" })),
    );
    await writeFile(
      join(stubDir, "progress.json"),
      JSON.stringify({
        ok: true,
        result: {
          dispatch: {
            id: "ctx_stub_run",
            status: "failed",
            progressNote: null,
            progressUpdatedAt: null,
            retryOfDispatchId: null,
            followUpOf: null,
            failureCount: 1,
            lastFailure: null,
            terminationReason: null,
          },
        },
      }),
    );
    await Bun.sleep(5_600);
    const phaseDeadline = Date.now() + 8_000;
    worker = await boardWorker();
    while (worker.state !== "failed" && Date.now() < phaseDeadline) {
      await Bun.sleep(150);
      worker = await boardWorker();
    }
    expect(worker).toMatchObject({ state: "failed", reason: "Link failure reason" });
    const showsAfter = (await readFile(join(stubDir, "calls.log"), "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line.includes("ctx_stub_run")).length;
    expect(showsAfter).toBeGreaterThan(showsBefore);
    // The detail takes the same path: failed from the show, reason from its link.
    const detailWorker = async () => {
      const body = JSON.parse((await get("/api/items/itm_stub1")).body);
      return body.item?.workers?.[0] as { state?: string; reason?: string | null } | undefined;
    };
    let detail = await detailWorker();
    const detailDeadline = Date.now() + 8_000;
    while (detail?.state !== "failed" && Date.now() < detailDeadline) {
      await Bun.sleep(150);
      detail = await detailWorker();
    }
    expect(detail).toMatchObject({ state: "failed", reason: "Link failure reason" });
  }, 40_000);
});
