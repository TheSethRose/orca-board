import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHIEF_DONE_MEANS,
  createChiefItem,
  isLoopbackAddress,
  parseCreatedNumber,
  parseNewCardInput,
  readWakeUrl,
  wakeChief,
} from "../src/new-card";
import type { Runner } from "../src/orca";

const created = (number: number) =>
  JSON.stringify({ ok: true, result: { item: { uid: "itm_fake", number } } });

function fakeRunner(reply: { stdout: string; code?: number }): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (args) => {
    calls.push(args);
    return { stdout: reply.stdout, stderr: "", code: reply.code ?? 0 };
  };
  return { run, calls };
}

describe("parseNewCardInput", () => {
  test("trims the title and keeps the details as typed", () => {
    expect(parseNewCardInput({ title: "  Fix the thing  ", details: "**why**\n- one" })).toEqual({
      title: "Fix the thing",
      details: "**why**\n- one",
    });
  });

  test("details default to empty", () => {
    expect(parseNewCardInput({ title: "Hello" })).toEqual({ title: "Hello", details: "" });
  });

  test.each([{}, { title: "" }, { title: "   " }, { title: 42 }, { details: "x" }, null, "nope"])(
    "rejects %p",
    (value) => {
      expect(() => parseNewCardInput(value)).toThrow(/title|JSON/i);
    },
  );

  test("rejects non-text details", () => {
    expect(() => parseNewCardInput({ title: "Hello", details: 12 })).toThrow(/Details/);
  });
});

describe("parseCreatedNumber", () => {
  test("reads the number from result.item", () => {
    expect(parseCreatedNumber(created(42))).toBe(42);
  });

  test("reads the number from result directly", () => {
    expect(parseCreatedNumber(JSON.stringify({ ok: true, result: { number: 7 } }))).toBe(7);
  });

  test.each(["not json", "{}", JSON.stringify({ ok: true, result: {} })])(
    "throws on %s",
    (stdout) => {
      expect(() => parseCreatedNumber(stdout)).toThrow();
    },
  );
});

describe("createChiefItem", () => {
  test("passes title, description, done-means,-for Chief and --json", async () => {
    const { run, calls } = fakeRunner({ stdout: created(55) });
    const number = await createChiefItem(run, {
      title: "Made up title",
      details: "**Bold** details",
    });
    expect(number).toBe(55);
    expect(calls).toEqual([
      [
        "bot",
        "item",
        "add",
        "--title",
        "Made up title",
        "--description",
        "**Bold** details",
        "--done-means",
        CHIEF_DONE_MEANS,
        "--for",
        "bot:Chief",
        "--json",
      ],
    ]);
  });

  test("omits --description when the details are blank", async () => {
    const { run, calls } = fakeRunner({ stdout: created(56) });
    await expect(createChiefItem(run, { title: "T", details: "  \n " })).resolves.toBe(56);
    expect(calls[0]).not.toContain("--description");
    expect(calls[0]).toContain("--for");
    expect(calls[0]).toContain("bot:Chief");
  });

  test("throws without echoing the input when the CLI fails", async () => {
    const { run } = fakeRunner({ stdout: "", code: 1 });
    await expect(
      createChiefItem(run, { title: "Secret made up title", details: "secret details" }),
    ).rejects.toThrow(/could not create/i);
  });
});

describe("readWakeUrl", () => {
  let dir = "";

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  test("a missing file means no wake URL", async () => {
    dir = await mkdtemp(join(tmpdir(), "orca-board-wake-"));
    expect(await readWakeUrl(join(dir, "does-not-exist"))).toBeNull();
  });

  test("a blank file means no wake URL", async () => {
    dir = await mkdtemp(join(tmpdir(), "orca-board-wake-"));
    const path = join(dir, "wake-url");
    await writeFile(path, "  \n\t\n");
    expect(await readWakeUrl(path)).toBeNull();
  });

  test("surrounding whitespace is trimmed", async () => {
    dir = await mkdtemp(join(tmpdir(), "orca-board-wake-"));
    const path = join(dir, "wake-url");
    await writeFile(path, "  http://127.0.0.1:9/fake-wake \n");
    expect(await readWakeUrl(path)).toBe("http://127.0.0.1:9/fake-wake");
  });
});

describe("wakeChief", () => {
  test("POSTs the bot, number and title JSON to a localhost stub", async () => {
    const seen: { method: string; type: string | null; body: unknown }[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push({
          method: req.method,
          type: req.headers.get("content-type"),
          body: await req.json().catch(() => null),
        });
        return new Response(null, { status: 204 });
      },
    });
    try {
      const ok = await wakeChief({
        url: `http://127.0.0.1:${stub.port}/fake-wake`,
        number: 77,
        title: "Wake me",
      });
      expect(ok).toBe(true);
      expect(seen).toEqual([
        {
          method: "POST",
          type: "application/json",
          body: { bot: "Chief", number: 77, title: "Wake me" },
        },
      ]);
    } finally {
      stub.stop(true);
    }
  });

  test("a failing wake is a quiet false", async () => {
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("no", { status: 500 }),
    });
    const port = stub.port;
    stub.stop(true);
    // Nothing listens on that port now, so the POST cannot connect.
    expect(
      await wakeChief({ url: `http://127.0.0.1:${port}/fake-wake`, number: 1, title: "T" }),
    ).toBe(false);
  });

  test("a slow wake times out as false, fast", async () => {
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await Bun.sleep(2_000);
        return new Response(null, { status: 200 });
      },
    });
    try {
      const started = Date.now();
      const ok = await wakeChief({
        url: `http://127.0.0.1:${stub.port}/fake-wake`,
        number: 1,
        title: "T",
        timeoutMs: 50,
      });
      expect(ok).toBe(false);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      stub.stop(true);
    }
  });
});

describe("isLoopbackAddress", () => {
  test.each(["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1"])("%s is loopback", (ip) => {
    expect(isLoopbackAddress(ip)).toBe(true);
  });

  test.each(["8.8.8.8", "192.168.1.5", "10.0.0.1", "evil.example", "", null, undefined])(
    "%p is not loopback",
    (ip) => {
      expect(isLoopbackAddress(ip)).toBe(false);
    },
  );
});

/** A spawned board server on a random port, with the env given by the test. */
interface Board {
  port: number;
  stop: () => void;
}

const stoppers: (() => void)[] = [];

afterEach(() => {
  for (const stop of stoppers.splice(0)) stop();
});

async function startBoard(env: Record<string, string>): Promise<Board> {
  const port = 46_000 + Math.floor(Math.random() * 1_000);
  const proc = Bun.spawn(["bun", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), ORCA_BOARD_FIXTURE: "", ...env },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("orca-board on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const board: Board = { port, stop: () => proc.kill() };
  stoppers.push(board.stop);
  return board;
}

function httpRequest(
  port: number,
  method: string,
  path: string,
  body: string | undefined,
  host: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: { host, ...(body ? { "content-type": "application/json" } : {}) },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const postCard = (board: Board, payload: unknown, host?: string) =>
  httpRequest(
    board.port,
    "POST",
    "/api/items",
    JSON.stringify(payload),
    host ?? `127.0.0.1:${board.port}`,
  );

/** A fake `orca` executable: records its arguments, then plays back canned JSON. */
async function writeFakeOrca(dir: string): Promise<{ cli: string; argsFile: string }> {
  const argsFile = join(dir, "orca-args.txt");
  await writeFile(argsFile, "");
  const cli = join(dir, "fake-orca");
  await writeFile(
    cli,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> '${argsFile}'`,
      `printf '%s\\n' '---' >> '${argsFile}'`,
      'case " $* " in',
      '  *" item add "*)',
      `    printf '%s\\n' '${created(777)}'`,
      "    ;;",
      '  *"bot list"*)',
      `    printf '%s\\n' '{"ok":true,"result":{"bots":[]}}'`,
      "    ;;",
      "  *)",
      `    printf '%s\\n' '{"ok":true,"result":{"items":[]}}'`,
      "    ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(cli, 0o755);
  return { cli, argsFile };
}

function argBlocks(text: string): string[][] {
  return text
    .split("---\n")
    .map((block) => block.split("\n").filter(Boolean))
    .filter((block) => block.length > 0);
}

describe("POST /api/items with a stubbed orca executable", () => {
  test("validates, creates Chief's item, and falls back when the wake file is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });

      const blank = await postCard(board, { title: "   ", details: "x" });
      expect(blank.status).toBe(400);
      expect(JSON.parse(blank.body)).toEqual({ ok: false, error: expect.any(String) });

      const noTitle = await postCard(board, { details: "x" });
      expect(noTitle.status).toBe(400);

      const saved = await postCard(board, {
        title: "  Made up title  ",
        details: "**Bold** details",
      });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 777,
        title: "Made up title",
        woken: false,
      });

      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toEqual([
        "bot",
        "item",
        "add",
        "--title",
        "Made up title",
        "--description",
        "**Bold** details",
        "--done-means",
        CHIEF_DONE_MEANS,
        "--for",
        "bot:Chief",
        "--json",
      ]);

      const evil = await postCard(
        board,
        { title: "Made up title", details: "" },
        `evil.example:${board.port}`,
      );
      expect(evil.status).toBe(403);
      // The rejected request never reached the CLI.
      expect(argBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("POSTs the wake JSON to the stub at the wake-url file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    try {
      const { cli } = await writeFakeOrca(dir);
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake\n`);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: wakeFile,
      });
      const saved = await postCard(board, { title: "Wake me", details: "" });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 777,
        title: "Wake me",
        woken: true,
      });
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Wake me" }]);
      expect(saved.body).not.toContain("fake-wake");
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed wake POST still saves the card", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("no", { status: 500 }),
    });
    try {
      const { cli } = await writeFakeOrca(dir);
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake`);
      const board = await startBoard({
        ORCA_CLI: cli,
        ORCA_BOARD_WAKE_URL_FILE: wakeFile,
      });
      const saved = await postCard(board, { title: "Still saved", details: "body" });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 777,
        title: "Still saved",
        woken: false,
      });
      expect(saved.body).not.toContain("fake-wake");
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/items in fixture mode", () => {
  test("saves a stubbed Chief card with no wake file and shows it on the board", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-"));
    try {
      const board = await startBoard({
        ORCA_BOARD_FIXTURE: "fixtures/items.json",
        // A CLI that cannot run proves fixture mode never calls it.
        ORCA_CLI: "/nonexistent/orca",
        ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url"),
      });
      const saved = await postCard(board, { title: "Fixture card", details: "- one" });
      expect(saved.status).toBe(201);
      expect(JSON.parse(saved.body)).toEqual({
        ok: true,
        number: 999,
        title: "Fixture card",
        woken: false,
      });

      const list = JSON.parse(
        (await httpRequest(board.port, "GET", "/api/items", undefined, `127.0.0.1:${board.port}`))
          .body,
      );
      const card = list.items.find((i: { title: string }) => i.title === "Fixture card");
      expect(card).toBeDefined();
      expect(card.owner).toBe("Chief");
      expect(card.number).toBe(999);
      expect(card.status).toBe("planned");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
