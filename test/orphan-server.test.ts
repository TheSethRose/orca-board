import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 46_000 + Math.floor(Math.random() * 1_000);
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

beforeAll(async () => {
  stubDir = await mkdtemp(join(tmpdir(), "orca-board-orphan-stub-"));
  const write = (name: string, value: unknown) =>
    writeFile(join(stubDir, name), JSON.stringify(value));
  // nova holds no items at all: its work list must still be read for honest coverage.
  await write("bots.json", { ok: true, result: { bots: [{ name: "atlas" }, { name: "nova" }] } });
  await write("items-atlas.json", {
    ok: true,
    result: {
      items: [
        {
          uid: "itm_stub1",
          number: 1,
          owner: { botId: "bot_atlas", name: "atlas" },
          assignee: { kind: "bot", botId: "bot_atlas", name: "atlas" },
          title: "Stub running item",
          status: "in_progress",
          links: [
            {
              kind: "dispatch",
              ref: "ctx_orig",
              latest: "ctx_latest",
              title: "Stub work",
              state: "working",
              agent: "opencode",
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
        },
      ],
    },
  });
  await write("items-nova.json", { ok: true, result: { items: [] } });
  await write("work-atlas.json", {
    ok: true,
    result: {
      botName: "atlas",
      items: [
        {
          dispatchId: "ctx_latest",
          state: "working",
          agent: "opencode",
          title: "Stub work",
          startedAt: 1_797_758_000_000,
          pr: null,
          workspace: "stub-ws",
          source: { source: "app", title: "Home" },
          server: null,
        },
        {
          dispatchId: "ctx_orphan",
          state: "working",
          agent: "opencode",
          title: "No card work",
          startedAt: 1_797_758_100_000,
          pr: null,
          workspace: "stub-ws",
          source: { source: "app", title: "Home" },
          server: "srv-1",
        },
      ],
      workspaces: [],
    },
  });
  await write("work-nova.json", {
    ok: true,
    result: { botName: "nova", items: [], workspaces: [] },
  });
  // Served only while the card-cursor marker exists: every atlas page names
  // the same next cursor, so the card read stops partial with a warning.
  await write("items-atlas-cursor.json", {
    ok: true,
    result: {
      items: [
        {
          uid: "itm_stub1",
          number: 1,
          owner: { botId: "bot_atlas", name: "atlas" },
          assignee: { kind: "bot", botId: "bot_atlas", name: "atlas" },
          title: "Stub running item",
          status: "in_progress",
          links: [
            {
              kind: "dispatch",
              ref: "ctx_orig",
              latest: "ctx_latest",
              title: "Stub work",
              state: "working",
              agent: "opencode",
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
        },
      ],
      nextCursor: "loop",
    },
  });
  // Served only while the work-partial marker exists: the atlas rows arrive,
  // but the reply itself signals a partial read with a warning text.
  await write("work-atlas-partial.json", {
    ok: true,
    result: {
      botName: "atlas",
      warning: "showing the first workers only",
      items: [
        {
          dispatchId: "ctx_latest",
          state: "working",
          agent: "opencode",
          title: "Stub work",
          startedAt: 1_797_758_000_000,
          pr: null,
          workspace: "stub-ws",
          source: { source: "app", title: "Home" },
          server: null,
        },
        {
          dispatchId: "ctx_orphan",
          state: "working",
          agent: "opencode",
          title: "No card work",
          startedAt: 1_797_758_100_000,
          pr: null,
          workspace: "stub-ws",
          source: { source: "app", title: "Home" },
          server: "srv-1",
        },
      ],
      workspaces: [],
    },
  });
  await write("progress.json", {
    ok: true,
    result: { dispatch: { id: "ctx_latest", status: "dispatched", progressNote: null } },
  });
  // nova's work list fails until the test drops the nova-ok marker, then reads empty.
  const script = `#!/bin/sh
dir=$(dirname "$0")
printf '%s\\n' "$*" >> "$dir/calls.log"
if [ "$1 $2" = "bot list" ]; then cat "$dir/bots.json"; exit 0; fi
if [ "$1" = "orchestration" ]; then cat "$dir/progress.json"; exit 0; fi
if [ "$1 $2" = "bot work" ]; then
  case "$*" in
    *"--bot nova"*)
      if [ -f "$dir/nova-ok" ]; then cat "$dir/work-nova.json"; exit 0; fi
      echo '{"ok":false,"error":{"message":"nova work list unavailable"}}' >&2
      exit 1
      ;;
    *"--bot atlas"*) if [ -f "$dir/work-partial" ]; then cat "$dir/work-atlas-partial.json"; else cat "$dir/work-atlas.json"; fi ;;
    *) echo '{"ok":true,"result":{"items":[],"workspaces":[]}}' ;;
  esac
  exit 0
fi
if [ "$1 $2 $3" = "bot item list" ]; then
  case "$*" in *"--bot atlas"*) if [ -f "$dir/card-cursor" ]; then cat "$dir/items-atlas-cursor.json"; else cat "$dir/items-atlas.json"; fi ;; *"--bot nova"*) cat "$dir/items-nova.json" ;; *) echo '{"ok":true,"result":{"items":[]}}' ;; esac
  exit 0
fi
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
  // These tests change the work lists between refreshes, so none may be kept.
  env.ORCA_WORK_LIST_CACHE_MS = "0";
  env.PORT = String(PORT);
  env.ORCA_CLI = scriptPath;
  // Short enough to refresh quickly, long enough that one check fits in one cache window.
  env.ORCA_BOARD_CACHE_MS = "1000";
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

/** Polls a board read until the orphan report matches (paint-first), or the deadline. */
async function pollOrphans(
  when: (report: ReturnType<typeof JSON.parse>) => boolean,
): Promise<ReturnType<typeof JSON.parse>> {
  const deadline = Date.now() + 18_000;
  let body: ReturnType<typeof JSON.parse> = null;
  while (Date.now() < deadline) {
    body = JSON.parse((await get("/api/items")).body);
    if (body?.orphans && when(body.orphans)) return body;
    await Bun.sleep(150);
  }
  return body;
}

describe("orphan report through the board load cycle", () => {
  test("a failed bot page marks coverage incomplete, suppresses the total, and still lists found orphans", async () => {
    const body = await pollOrphans((report) => report.complete === false);
    expect(body.ok).toBe(true);
    expect(body.orphans.complete).toBe(false);
    expect(body.orphans.incompleteBots).toEqual(["nova"]);
    expect("total" in body.orphans).toBe(false);
    expect(body.orphans.orphans).toEqual([
      {
        dispatchId: "ctx_orphan",
        bot: "atlas",
        agent: "opencode",
        title: "No card work",
        state: "working",
        startedAt: 1_797_758_100_000,
        pr: null,
        source: "Home",
        workspace: "stub-ws",
        server: "srv-1",
      },
    ]);
    // The matched latest dispatch is not listed, and the item itself is unaffected.
    const item = body.items.find((entry: { id: string }) => entry.id === "itm_stub1");
    expect(item.workers[0].dispatchId).toBe("ctx_latest");
    const lines = await callLines();
    expect(lines.filter((line) => line.startsWith("bot work list --bot nova")).length).toBe(1);
  });

  test("the next refresh retries the failed page; an empty success completes coverage with a total", async () => {
    await writeFile(join(stubDir, "nova-ok"), "");
    const body = await pollOrphans((report) => report.complete === true);
    expect(body.orphans.complete).toBe(true);
    expect(body.orphans.incompleteBots).toEqual([]);
    expect(body.orphans.total).toBe(1);
    expect(body.orphans.orphans.map((orphan: { dispatchId: string }) => orphan.dispatchId)).toEqual(
      ["ctx_orphan"],
    );
    const lines = await callLines();
    // Retried on the next cycle, not in a tight loop inside the failed one.
    expect(lines.filter((line) => line.startsWith("bot work list --bot nova")).length).toBe(2);
  }, 30_000);

  test("a partial card read poisons coverage for that bot, with no total", async () => {
    await writeFile(join(stubDir, "card-cursor"), "");
    try {
      const body = await pollOrphans(
        (report) => report.complete === false && report.incompleteBots.includes("atlas"),
      );
      expect(body.warning).toMatch(/repeated a page cursor/);
      expect(body.orphans.complete).toBe(false);
      expect(body.orphans.incompleteBots).toEqual(["atlas"]);
      expect("total" in body.orphans).toBe(false);
      // Found orphans still list, and the partial cards still render.
      expect(
        body.orphans.orphans.map((orphan: { dispatchId: string }) => orphan.dispatchId),
      ).toEqual(["ctx_orphan"]);
      expect(body.items.some((entry: { id: string }) => entry.id === "itm_stub1")).toBe(true);
    } finally {
      await rm(join(stubDir, "card-cursor"), { force: true });
    }
    const clean = await pollOrphans((report) => report.complete === true);
    expect(clean.orphans.total).toBe(1);
  }, 45_000);

  test("a partial work-list reply poisons coverage for that bot, rows still count as found", async () => {
    await writeFile(join(stubDir, "work-partial"), "");
    try {
      const body = await pollOrphans(
        (report) => report.complete === false && report.incompleteBots.includes("atlas"),
      );
      expect(body.orphans.incompleteBots).toEqual(["atlas"]);
      expect("total" in body.orphans).toBe(false);
      expect(
        body.orphans.orphans.map((orphan: { dispatchId: string }) => orphan.dispatchId),
      ).toEqual(["ctx_orphan"]);
    } finally {
      await rm(join(stubDir, "work-partial"), { force: true });
    }
    const clean = await pollOrphans((report) => report.complete === true);
    expect(clean.orphans.total).toBe(1);
  }, 45_000);

  test("the published report carries when it was compared and its pending state", async () => {
    const body = await pollOrphans((report) => report.complete === true);
    expect(typeof body.orphans.comparedAt).toBe("number");
    expect(body.orphans.comparedAt).toBeGreaterThan(0);
    expect(typeof body.orphans.pending).toBe("boolean");
  }, 30_000);
});
