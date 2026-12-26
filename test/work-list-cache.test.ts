import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let server: ReturnType<typeof Bun.spawn> | null = null;
let dir: string;
let base: string;

const item = (owner: string) => ({
  uid: `itm_${owner}`,
  number: 1,
  owner: { botId: `bot_${owner}`, name: owner },
  title: `${owner} item`,
  status: "planned",
  links: [{ kind: "dispatch", ref: `ctx_${owner}`, latest: `ctx_${owner}`, state: "finished" }],
  lastActivityAt: 1_797_758_600_000,
  createdAt: 1_797_750_000_000,
  updatedAt: 1_797_758_600_000,
  closedAt: null,
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orca-board-work-list-"));
  const cli = join(dir, "fake-orca.sh");
  // Nova's work list always fails. A save replies without a card number, which still
  // counts as a save the board must show.
  await writeFile(
    cli,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${dir}/calls.log'
case "$*" in
  "bot list "*) echo '{"ok":true,"result":{"bots":[{"name":"Chief"},{"name":"nova"}]}}' ;;
  "bot work list --bot nova"*) exit 1 ;;
  "bot work list "*) echo '{"ok":true,"result":{"items":[]}}' ;;
  "bot item list "*) echo '{"ok":true,"result":{"items":[]}}' ;;
  "bot item show --id itm_Chief "*) echo '${JSON.stringify({ ok: true, result: { item: item("Chief"), events: [] } })}' ;;
  "bot item show --id itm_nova "*) echo '${JSON.stringify({ ok: true, result: { item: item("nova"), events: [] } })}' ;;
  "bot chats "*) echo '{"ok":true,"result":{"chats":[{"id":"chat_home","home":true}]}}' ;;
  *) echo '{"ok":true,"result":{}}' ;;
esac
`,
  );
  await chmod(cli, 0o755);
});

afterEach(async () => {
  server?.kill();
  server = null;
  await rm(dir, { recursive: true, force: true });
});

async function start(env: Record<string, string> = {}): Promise<void> {
  const port = 50_000 + Math.floor(Math.random() * 1_000);
  base = `http://127.0.0.1:${port}`;
  server = Bun.spawn(["bun", "src/server.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      ORCA_BOARD_FIXTURE: "",
      ORCA_BOARD_WAKE_URL_FILE: join(dir, "no-wake-url"),
      ORCA_CLI: join(dir, "fake-orca.sh"),
      ...env,
    },
    stdout: "pipe",
    stderr: "ignore",
  });
  const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("orca-board on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
}

const get = async (path: string) => (await fetch(`${base}${path}`)).json();

async function workReads(bot: string): Promise<number> {
  const log = await readFile(join(dir, "calls.log"), "utf8").catch(() => "");
  return log.split("\n").filter((line) => line.startsWith(`bot work list --bot ${bot}`)).length;
}

/** Waits for a finished comparison newer than `after` and returns when its lists were read. */
async function comparedAt(after = 0): Promise<number> {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const { orphans } = await get("/api/items");
    if (orphans && !orphans.pending && orphans.comparedAt > after) return orphans.comparedAt;
    await Bun.sleep(25);
  }
  throw new Error("no finished comparison");
}

/** Waits for a read count, then allows time for an unwanted extra read to appear. */
async function expectWorkReads(bot: string, count: number): Promise<void> {
  const deadline = Date.now() + 4_000;
  while ((await workReads(bot)) < count && Date.now() < deadline) await Bun.sleep(25);
  await Bun.sleep(250);
  expect(await workReads(bot)).toBe(count);
}

describe("kept work lists", () => {
  test("a good list is reused, and a failed one is read again on the next load", async () => {
    await start();
    await comparedAt();
    await expectWorkReads("Chief", 1);
    await expectWorkReads("nova", 1);
    expect((await get("/api/items/itm_Chief")).ok).toBe(true);
    expect((await get("/api/items/itm_nova")).ok).toBe(true);
    await expectWorkReads("nova", 2);
    expect(await workReads("Chief")).toBe(1);
  });

  test("a list past its time limit is read again", async () => {
    await start({ ORCA_WORK_LIST_CACHE_MS: "100" });
    await comparedAt();
    await Bun.sleep(150);
    expect((await get("/api/items/itm_Chief")).ok).toBe(true);
    await expectWorkReads("Chief", 2);
  });

  test("a save on the board rereads every list at once", async () => {
    await start();
    const before = await comparedAt();
    const saved = await fetch(`${base}/api/items`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ title: "New card", details: "" }),
    });
    expect((await saved.json()).code).toBe("uncertain");
    expect(await comparedAt(before)).toBeGreaterThan(before);
    await expectWorkReads("Chief", 2);
  });
});
