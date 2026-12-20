import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_ATTACHMENT_BYTES } from "../src/attachment";

// These tests post multipart saves to a spawned board server on an alternate port, with
// a fake orca CLI and a wake stub. Nothing reaches a real item or a real wake: the CLI
// is a shell script in a temp dir and the wake URL file points at the local stub.

interface Stopper {
  stop: () => void;
}
const stoppers: Stopper[] = [];

afterEach(() => {
  for (const stopper of stoppers.splice(0)) {
    try {
      stopper.stop();
    } catch {
      // Already stopped by the test itself.
    }
  }
});

const created = (number: number) =>
  JSON.stringify({ ok: true, result: { item: { uid: "itm_fake", number } } });

/** A fake `orca` executable: records its arguments, then plays back canned JSON. */
async function writeFakeOrca(
  dir: string,
  opts: { addExit?: number } = {},
): Promise<{ cli: string; argsFile: string }> {
  const argsFile = join(dir, "orca-args.txt");
  await writeFile(argsFile, "");
  const cli = join(dir, "fake-orca");
  const botsReply = JSON.stringify({
    ok: true,
    result: { bots: [{ name: "Chief" }, { name: "Atlas" }] },
  });
  await writeFile(
    cli,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> '${argsFile}'`,
      `printf '%s\\n' '---' >> '${argsFile}'`,
      'case " $* " in',
      '  *" item add "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "chief-home-session" ] || [ "$ORCA_AGENT_SESSION_ID" = "atlas-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      `    printf '%s\\n' '${created(777)}'`,
      ...(opts.addExit ? [`    exit ${opts.addExit}`] : []),
      "    ;;",
      '  *" item comment "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "chief-home-session" ] || [ "$ORCA_AGENT_SESSION_ID" = "atlas-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      '    case " $* " in *bad*) printf \'%s\\n\' \'{"ok":false,"error":{"message":"stub comment failure"}}\' >&2; exit 1 ;; esac',
      `    printf '%s\\n' '{"ok":true,"result":{"eventId":"e9"}}'`,
      "    ;;",
      '  *"bot chats"*)',
      "    sid=chief-home-session",
      '    case " $* " in *"--bot Atlas"*) sid=atlas-home-session ;; esac',
      `    printf '{"ok":true,"result":{"chats":[{"id":"%s","home":true,"homeOf":"owner","closed":false}]}}\\n' "$sid"`,
      "    ;;",
      '  *"bot list"*)',
      `    printf '%s\\n' '${botsReply}'`,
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

async function startBoard(
  env: Record<string, string>,
): Promise<{ port: number; stop: () => void }> {
  const port = 48_000 + Math.floor(Math.random() * 1_000);
  const proc = Bun.spawn(["bun", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), ORCA_BOARD_FIXTURE: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const board = {
    port,
    stop: () => proc.kill(),
  };
  stoppers.push(board);
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("orca-board on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return board;
}

function argBlocks(text: string): string[][] {
  return text
    .split("---\n")
    .map((block) => block.split("\n").filter(Boolean))
    .filter((block) => block.length > 0);
}

function blockIndexes(blocks: string[][], pred: (block: string[]) => boolean): number[] {
  return blocks.map((block, index) => (pred(block) ? index : -1)).filter((index) => index >= 0);
}

const isAdd = (block: string[]) => block.includes("item") && block.includes("add");
const isComment = (block: string[]) => block.includes("item") && block.includes("comment");
const isWake = (block: string[]) => block.some((line) => line.startsWith("wake "));

interface Board {
  port: number;
  stop: () => void;
}

/** A board plus its wake stub, with every stub call appended to the CLI's ordered log. */
async function stagedBoard(opts: { addExit?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-multipart-"));
  const seen: unknown[] = [];
  const { cli, argsFile } = await writeFakeOrca(dir, opts);
  const stub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json().catch(() => null);
      seen.push(body);
      appendFileSync(argsFile, `wake ${JSON.stringify(body)}\n---\n`);
      return new Response(null, { status: 200 });
    },
  });
  stoppers.push({ stop: () => stub.stop(true) });
  const wakeFile = join(dir, "wake-url");
  await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake\n`);
  const board = await startBoard({ ORCA_CLI: cli, ORCA_BOARD_WAKE_URL_FILE: wakeFile });
  return { dir, seen, argsFile, stub, board };
}

/** Posts one multipart save to the board: text fields plus each file under the file field. */
async function postMultipart(
  board: Board,
  fields: Record<string, string>,
  files: { name: string; type?: string; bytes?: Uint8Array<ArrayBuffer> | string }[],
): Promise<{ status: number; body: Record<string, unknown> }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  for (const file of files) {
    form.append(
      "file",
      new File([file.bytes ?? file.name], file.name, { type: file.type ?? "text/plain" }),
    );
  }
  const response = await fetch(`http://127.0.0.1:${board.port}/api/items`, {
    method: "POST",
    body: form,
  });
  const body = (await response.json()) as Record<string, unknown>;
  return { status: response.status, body };
}

describe("POST /api/items done-means empty versus absent", () => {
  test("an explicit empty done-means stores empty while an absent one keeps the default", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      const post = async (payload: Record<string, unknown>) => {
        const response = await fetch(`http://127.0.0.1:${board.port}/api/items`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        return {
          status: response.status,
          body: (await response.json()) as Record<string, unknown>,
        };
      };

      const empty = await post({ title: "Empty done means", details: "", doneMeans: "" });
      expect(empty.status).toBe(201);
      expect(empty.body).toMatchObject({ ok: true, bot: "Chief", woken: true });

      const absent = await post({ title: "Default done means", details: "" });
      expect(absent.status).toBe(201);
      expect(absent.body).toMatchObject({ ok: true, bot: "Chief", woken: true });

      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      const adds = blockIndexes(blocks, isAdd).map((index) => blocks[index] as string[]);
      expect(adds).toHaveLength(2);
      // The empty argument was dropped by the line split, so --for follows --done-means.
      expect(adds[0]?.[adds[0].indexOf("--done-means") + 1]).toBe("--for");
      expect(adds[1]).toContain("Chief routes it and links the work");
      expect(seen).toEqual([
        { bot: "Chief", number: 777, title: "Empty done means" },
        { bot: "Chief", number: 777, title: "Default done means" },
      ]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/items multipart saves with files", () => {
  test("stores each file on the new item before the single chosen-bot wake", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      const saved = await postMultipart(
        board,
        {
          title: "With files",
          details: "see shots",
          bot: "atlas",
          doneMeans: "Atlas ships it",
          idempotencyKey: "order-key",
        },
        [
          { name: "shot.png", type: "image/png", bytes: "png-bytes" },
          { name: "notes.txt", bytes: "notes" },
        ],
      );
      expect(saved.status).toBe(201);
      expect(saved.body).toEqual({
        ok: true,
        number: 777,
        title: "With files",
        woken: true,
        bot: "Atlas",
        attachments: { saved: 2, failures: [] },
      });

      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      const adds = blockIndexes(blocks, isAdd);
      const comments = blockIndexes(blocks, isComment);
      const wakes = blockIndexes(blocks, isWake);
      expect(adds).toHaveLength(1);
      expect(comments).toHaveLength(2);
      expect(wakes).toHaveLength(1);
      expect(blocks[adds[0] as number]).toContain("bot:Atlas");
      for (const index of comments) {
        expect(blocks[index]).toContain("itm_fake");
        expect((adds[0] as number) < index && index < (wakes[0] as number)).toBe(true);
      }
      const storedNames = comments.map(
        (index) => blocks[index]?.find((arg) => arg.endsWith(".png") || arg.endsWith(".txt")) ?? "",
      );
      expect(storedNames[0]).toContain("shot.png");
      expect(storedNames[1]).toContain("notes.txt");
      expect(seen).toEqual([{ bot: "Atlas", number: 777, title: "With files" }]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("one file failing to store names that file, keeps the rest, and wakes once", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      const saved = await postMultipart(
        board,
        { title: "Partial", details: "", bot: "Chief", idempotencyKey: "partial-key" },
        [{ name: "good.txt" }, { name: "bad.png", type: "image/png" }, { name: "also.txt" }],
      );
      expect(saved.status).toBe(201);
      expect(saved.body).toEqual({
        ok: true,
        number: 777,
        title: "Partial",
        woken: true,
        bot: "Chief",
        attachments: {
          saved: 2,
          failures: [{ filename: "bad.png", error: "Could not attach the file. Try again." }],
        },
      });
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blockIndexes(blocks, isAdd)).toHaveLength(1);
      expect(blockIndexes(blocks, isComment)).toHaveLength(3);
      expect(blockIndexes(blocks, isWake)).toHaveLength(1);
      expect(Math.max(...blockIndexes(blocks, isComment))).toBeLessThan(
        blockIndexes(blocks, isWake)[0] as number,
      );
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Partial" }]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an over-cap file fails by name while the card and the other file save", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      const big = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
      const saved = await postMultipart(
        board,
        { title: "Big and small", details: "", idempotencyKey: "big-key" },
        [
          { name: "big.txt", bytes: big },
          { name: "small.txt", bytes: "small" },
        ],
      );
      expect(saved.status).toBe(201);
      expect(saved.body).toMatchObject({
        ok: true,
        attachments: {
          saved: 1,
          failures: [
            {
              filename: "big.txt",
              error: "That file is too large. Attachments take up to 10 MB.",
            },
          ],
        },
      });
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      // Only the small file reached storage, and the wake still fired once, after it.
      expect(blockIndexes(blocks, isComment)).toHaveLength(1);
      expect(blockIndexes(blocks, isWake)).toHaveLength(1);
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Big and small" }]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unknown bot attaches nothing, creates nothing, and wakes nobody", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      const saved = await postMultipart(
        board,
        { title: "Nobody", details: "", bot: "Nope", idempotencyKey: "nobody-key" },
        [{ name: "shot.png", type: "image/png" }],
      );
      expect(saved.status).toBe(400);
      expect(saved.body).toEqual({ ok: false, error: "That bot is not available." });
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blockIndexes(blocks, isAdd)).toHaveLength(0);
      expect(blockIndexes(blocks, isComment)).toHaveLength(0);
      expect(seen).toEqual([]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed create attaches nothing and wakes nobody", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard({ addExit: 1 });
    try {
      const saved = await postMultipart(
        board,
        { title: "Doomed", details: "", idempotencyKey: "doomed-key" },
        [{ name: "shot.png", type: "image/png" }],
      );
      expect(saved.status).toBe(502);
      expect(saved.body).toEqual({ ok: false, error: "Could not save the card. Try again." });
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blockIndexes(blocks, isComment)).toHaveLength(0);
      expect(seen).toEqual([]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the same key with the same files replays the outcome with no second writes", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      const fields = {
        title: "Retry me",
        details: "",
        bot: "Chief",
        idempotencyKey: "retry-key",
      };
      const files = [
        { name: "one.txt", bytes: "one" },
        { name: "two.txt", bytes: "two" },
      ];
      const first = await postMultipart(board, fields, files);
      expect(first.status).toBe(201);
      const second = await postMultipart(board, fields, files);
      expect(second.status).toBe(201);
      expect(second.body).toEqual(first.body);

      let blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blockIndexes(blocks, isAdd)).toHaveLength(1);
      expect(blockIndexes(blocks, isComment)).toHaveLength(2);
      expect(blockIndexes(blocks, isWake)).toHaveLength(1);
      expect(seen).toHaveLength(1);

      // The same key with a different file is a different save, refused.
      const different = await postMultipart(board, fields, [
        { name: "one.txt", bytes: "changed" },
        { name: "two.txt", bytes: "two" },
      ]);
      expect(different.status).toBe(409);
      expect(different.body).toEqual({
        ok: false,
        error: "That save key was already used for a different card.",
      });
      blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blockIndexes(blocks, isAdd)).toHaveLength(1);
      expect(blockIndexes(blocks, isComment)).toHaveLength(2);
      expect(seen).toHaveLength(1);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a body past the total cap is refused with the total named, creating and waking nothing", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      // Stand-in for an over-total body: only the declared content-length is sent
      // (one byte past the server cap of ten 10 MiB files plus 1 MiB of framing
      // slack), with no body bytes at all, so the test allocates nothing large.
      const declared = MAX_ATTACHMENT_BYTES * 10 + 1024 * 1024 + 1;
      const reply = await new Promise<string>((resolve, reject) => {
        let settled = false;
        const socket = connect(board.port, "127.0.0.1", () => {
          socket.write(
            `POST /api/items HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${board.port}\r\n` +
              `Content-Type: multipart/form-data; boundary=x\r\n` +
              `Content-Length: ${declared}\r\n` +
              `Connection: close\r\n\r\n`,
          );
        });
        let data = "";
        const finish = (value: string) => {
          if (settled) return;
          settled = true;
          socket.destroy();
          resolve(value);
        };
        socket.setTimeout(5_000, () => {
          socket.destroy();
          if (!settled) {
            settled = true;
            reject(new Error(`timed out waiting for the refusal; got: ${data.slice(0, 200)}`));
          }
        });
        socket.on("data", (chunk) => {
          data += chunk.toString();
          if (data.includes("too large together")) finish(data);
        });
        socket.on("end", () => finish(data));
        socket.on("error", (error) => {
          if (!settled) {
            settled = true;
            reject(error);
          }
        });
      });
      expect(reply).toContain("413");
      expect(reply).toContain(
        "The files together are too large. Attachments take up to 100 MB in total.",
      );
      expect(reply).not.toContain("That file is too large.");
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blockIndexes(blocks, isAdd)).toHaveLength(0);
      expect(blockIndexes(blocks, isComment)).toHaveLength(0);
      expect(seen).toEqual([]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("in fixture mode the files land on the made-up card in memory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-fixture-"));
    try {
      const board = await startBoard({
        ORCA_BOARD_FIXTURE: join(process.cwd(), "fixtures/items.json"),
      });
      const saved = await postMultipart(
        board,
        { title: "Fixture files", details: "", bot: "Chief", idempotencyKey: "fixture-key" },
        [{ name: "shot.txt", bytes: "fixture-bytes" }],
      );
      expect(saved.status).toBe(201);
      expect(saved.body).toMatchObject({
        ok: true,
        number: 999,
        woken: false,
        attachments: { saved: 1, failures: [] },
      });

      const detailResponse = await fetch(`http://127.0.0.1:${board.port}/api/items/itm_new_999`);
      const detail = (await detailResponse.json()) as {
        ok: boolean;
        item: { history: { attachments?: { name: string }[] }[] };
      };
      expect(detail.ok).toBe(true);
      const withAttachment = detail.item.history.find((entry) => entry.attachments?.length);
      expect(withAttachment?.attachments?.[0]?.name).toBe("shot.txt");

      const bytesResponse = await fetch(
        `http://127.0.0.1:${board.port}/api/items/itm_new_999/attachments/e-fixture-1__0`,
      );
      expect(bytesResponse.status).toBe(200);
      expect(await bytesResponse.text()).toBe("fixture-bytes");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
