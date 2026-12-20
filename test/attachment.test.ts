import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import detailFixture from "../fixtures/item-detail.json";
import {
  AttachmentFailedError,
  AttachmentValidationError,
  detectAttachmentType,
  MAX_ATTACHMENT_BYTES,
  parseAttachmentUpload,
  recordAttachment,
  resolveStoredAttachment,
  sanitizeFilename,
  storeAttachment,
} from "../src/attachment";
import {
  findAttachment,
  isStoredAttachmentPath,
  parseItemDetail,
  publicItemDetail,
} from "../src/detail";
import { CliError, type Runner } from "../src/orca";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03,
]);

describe("sanitizeFilename", () => {
  test.each([
    ["shot.png", "shot.png"],
    ["../../etc/passwd", "passwd"],
    ["..\\..\\evil\\shot.png", "shot.png"],
    ["/Users/sethrose/Pictures/my photo.jpg", "my photo.jpg"],
    ["a/b/", "b"],
    ["...hidden.png", "hidden.png"],
    ['weird<>:"|?*name.txt', "weird_______name.txt"],
    ["trailing dots...   ", "trailing dots"],
    ["  padded name.txt  ", "padded name.txt"],
  ])("sanitizes %j to %j", (raw, want) => {
    expect(sanitizeFilename(raw)).toBe(want);
  });

  test("empty and unusable names fall back, with the type extension when known", () => {
    expect(sanitizeFilename("")).toBe("attachment");
    expect(sanitizeFilename("///")).toBe("attachment");
    expect(sanitizeFilename("...")).toBe("attachment");
    expect(sanitizeFilename("", "image/png")).toBe("attachment.png");
    expect(sanitizeFilename("blob", "application/pdf")).toBe("blob");
  });

  test("control characters become underscores", () => {
    expect(sanitizeFilename("a\u0001b\u007fc.png")).toBe("a_b_c.png");
  });

  test("an overlong name keeps its extension and fits the byte cap", () => {
    const name = sanitizeFilename(`${"x".repeat(300)}.png`);
    expect(name.endsWith(".png")).toBe(true);
    expect(new TextEncoder().encode(name).byteLength).toBeLessThanOrEqual(200);
  });
});

describe("detectAttachmentType", () => {
  test("recognizes signatures in the bytes", () => {
    expect(detectAttachmentType(PNG_BYTES, null, "x")).toBe("image/png");
    expect(detectAttachmentType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), null, "x")).toBe(
      "image/jpeg",
    );
    expect(detectAttachmentType(new TextEncoder().encode("%PDF-1.7"), null, "x")).toBe(
      "application/pdf",
    );
  });

  test("falls back to the declared type, then a known extension, then octet-stream", () => {
    const text = new TextEncoder().encode("hello");
    expect(detectAttachmentType(text, "text/plain; charset=utf-8", "x.bin")).toBe("text/plain");
    expect(detectAttachmentType(text, "application/octet-stream", "notes.log")).toBe("text/plain");
    expect(detectAttachmentType(text, null, "data.unknownext")).toBe("application/octet-stream");
    expect(detectAttachmentType(text, "not a type", "noext")).toBe("application/octet-stream");
  });
});

describe("parseAttachmentUpload", () => {
  test("reads the file field with a sanitized name and detected type", async () => {
    const form = new FormData();
    form.append("file", new File([PNG_BYTES], "../../evil/shot.png", { type: "" }));
    const parsed = await parseAttachmentUpload(form);
    expect(parsed.filename).toBe("shot.png");
    expect(parsed.type).toBe("image/png");
    expect(parsed.bytes).toEqual(PNG_BYTES);
  });

  test("a missing or non-file field is a plain rejection", async () => {
    await expect(parseAttachmentUpload(new FormData())).rejects.toBeInstanceOf(
      AttachmentValidationError,
    );
    const form = new FormData();
    form.append("file", "just text");
    await expect(parseAttachmentUpload(form)).rejects.toBeInstanceOf(AttachmentValidationError);
  });

  test("a file over the cap is a 413", async () => {
    const form = new FormData();
    form.append(
      "file",
      new File([new Uint8Array(MAX_ATTACHMENT_BYTES + 1)], "big.bin", {
        type: "application/octet-stream",
      }),
    );
    const error = await parseAttachmentUpload(form).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AttachmentValidationError);
    expect((error as AttachmentValidationError).status).toBe(413);
  });
});

function fakeRunner(reply: {
  stdout: string;
  code?: number;
  stderr?: string;
  chatsStdout?: string;
  chatsCode?: number;
  recordThrows?: unknown;
  onRecord?: (filePath: string) => Promise<void> | void;
}): { run: Runner; calls: string[][]; envs: (Record<string, string> | undefined)[] } {
  const calls: string[][] = [];
  const envs: (Record<string, string> | undefined)[] = [];
  const run: Runner = async (args, _signal, env) => {
    calls.push(args);
    envs.push(env);
    if (args[0] === "bot" && args[1] === "chats") {
      return {
        stdout:
          reply.chatsStdout ??
          JSON.stringify({
            ok: true,
            result: {
              chats: [{ id: "atlas-home-session", home: true, homeOf: "owner", closed: false }],
            },
          }),
        stderr: "",
        code: reply.chatsCode ?? 0,
      };
    }
    const fileAt = args.indexOf("--file");
    if (fileAt >= 0 && reply.onRecord) await reply.onRecord(args[fileAt + 1] as string);
    if (reply.recordThrows) throw reply.recordThrows;
    return { stdout: reply.stdout, stderr: reply.stderr ?? "", code: reply.code ?? 0 };
  };
  return { run, calls, envs };
}

describe("recordAttachment", () => {
  const target = { uid: "itm_att2", owner: "atlas", filePath: "/tmp/orca-board-test/file.png" };

  test("looks up the owner home chat, then comments with --file as that chat", async () => {
    const { run, calls, envs } = fakeRunner({
      stdout: JSON.stringify({ ok: true, result: { eventId: "e77" } }),
    });
    await expect(recordAttachment(run, target)).resolves.toBe("e77");
    expect(calls).toEqual([
      ["bot", "chats", "--bot", "atlas", "--json"],
      ["bot", "item", "comment", "--id", "itm_att2", "--file", target.filePath, "--json"],
    ]);
    expect(envs[0]).toBeUndefined();
    expect(envs[1]).toEqual({ ORCA_AGENT_SESSION_ID: "atlas-home-session" });
  });

  test("a numeric event id reads in its e-prefixed form; no event id reads as null", async () => {
    const numeric = fakeRunner({
      stdout: JSON.stringify({ ok: true, result: { eventId: 77 } }),
    });
    await expect(recordAttachment(numeric.run, target)).resolves.toBe("e77");
    const bare = fakeRunner({ stdout: JSON.stringify({ ok: true, result: { item: {} } }) });
    await expect(recordAttachment(bare.run, target)).resolves.toBeNull();
    const junk = fakeRunner({ stdout: "attached, no json" });
    await expect(recordAttachment(junk.run, target)).resolves.toBeNull();
  });

  test("failures carry only a stage, a fixed code and an exit code", async () => {
    const exited = fakeRunner({
      stdout: "",
      code: 1,
      stderr: "boom SECRET-FILE-BYTES atlas-home-session http://x.test/y",
    });
    const exitError = await recordAttachment(exited.run, target).catch((c: unknown) => c);
    expect(exitError).toBeInstanceOf(AttachmentFailedError);
    expect((exitError as AttachmentFailedError).stage).toBe("record");
    expect((exitError as AttachmentFailedError).code).toBe("exit");
    expect((exitError as AttachmentFailedError).exitCode).toBe(1);
    expect((exitError as Error).message).not.toContain("SECRET-FILE-BYTES");
    expect((exitError as Error).message).not.toContain("atlas-home-session");

    const envelope = fakeRunner({
      stdout: JSON.stringify({ ok: false, error: { message: "nope SECRET" } }),
    });
    const envError = await recordAttachment(envelope.run, target).catch((c: unknown) => c);
    expect((envError as AttachmentFailedError).code).toBe("bad_reply");

    const timedOut = fakeRunner({
      stdout: "",
      recordThrows: new CliError("The Orca CLI did not answer within 20s.", "timeout"),
    });
    const timeoutError = await recordAttachment(timedOut.run, target).catch((c: unknown) => c);
    expect((timeoutError as AttachmentFailedError).code).toBe("timeout");
    expect((timeoutError as AttachmentFailedError).stage).toBe("record");
  });

  test("when the chats lookup fails, no comment is attempted", async () => {
    const { run, calls } = fakeRunner({ stdout: "", chatsCode: 2 });
    const error = await recordAttachment(run, target).catch((c: unknown) => c);
    expect((error as AttachmentFailedError).stage).toBe("lookup");
    expect(calls).toEqual([["bot", "chats", "--bot", "atlas", "--json"]]);
  });
});

describe("storeAttachment", () => {
  test("writes the exact bytes under the sanitized name, then always cleans up", async () => {
    let seenPath = "";
    let seenBytes: Uint8Array = new Uint8Array();
    const { run } = fakeRunner({
      stdout: JSON.stringify({ ok: true, result: { eventId: "e9" } }),
      onRecord: async (filePath) => {
        seenPath = filePath;
        seenBytes = new Uint8Array(await readFile(filePath));
      },
    });
    const bytes = new Uint8Array([...PNG_BYTES, 0xaa, 0xbb]);
    await expect(
      storeAttachment(run, { uid: "itm_att2", owner: "atlas", filename: "shot.png", bytes }),
    ).resolves.toBe("e9");
    expect(seenPath.endsWith("shot.png")).toBe(true);
    expect([...seenBytes]).toEqual([...bytes]);
    expect(existsSync(dirname(seenPath))).toBe(false);
  });

  test("the temporary file is cleaned up on failure too", async () => {
    let seenPath = "";
    const { run } = fakeRunner({
      stdout: "",
      code: 1,
      onRecord: (filePath) => {
        seenPath = filePath;
      },
    });
    await expect(
      storeAttachment(run, {
        uid: "itm_att2",
        owner: "atlas",
        filename: "shot.png",
        bytes: PNG_BYTES,
      }),
    ).rejects.toBeInstanceOf(AttachmentFailedError);
    expect(seenPath).not.toBe("");
    expect(existsSync(seenPath)).toBe(false);
    expect(existsSync(dirname(seenPath))).toBe(false);
  });
});

const STORE = "/Users/test/Library/Application Support/orca/agent-session-attachments";
const LOG_PATH = `${STORE}/11111111-2222-4333-8444-555555555555/run.log`;
const SHOT_PATH = `${STORE}/22222222-3333-4444-8555-666666666666/shot.png`;

const envelope = (events: unknown[]) =>
  JSON.stringify({
    ok: true,
    result: {
      item: { uid: "itm_x", status: "in_progress", owner: { name: "atlas" }, version: 2 },
      events,
    },
  });

const commented = (data: Record<string, unknown>) => ({
  id: "e5",
  kind: "commented",
  actor: { kind: "bot", botId: "bot_atlas" },
  data,
  at: 1_700_000_000_000,
});

describe("detail attachment parsing", () => {
  test("carries images and text file references with ids, kinds, names, types and sizes", () => {
    const item = parseItemDetail(
      envelope([
        commented({
          text: `Log attached.\n\n@${LOG_PATH} and @/tmp/not-a-store.txt`,
          images: [
            { path: SHOT_PATH, name: "shot.png", bytes: 42 },
            { path: "/tmp/bad.png", name: "bad.png" },
            "junk",
          ],
        }),
      ]),
    );
    expect(item.history).toHaveLength(1);
    expect(item.history[0]?.attachments).toEqual([
      {
        id: "e5__0",
        kind: "image",
        name: "shot.png",
        path: SHOT_PATH,
        type: "image/png",
        bytes: 42,
      },
      {
        id: "e5__1",
        kind: "file",
        name: "run.log",
        path: LOG_PATH,
        type: "text/plain",
        bytes: null,
      },
    ]);
  });

  test("entries without attachments carry no attachments field", () => {
    const item = parseItemDetail(
      envelope([
        { id: "e1", kind: "made", actor: { kind: "bot", botId: "b" }, data: {}, at: 1 },
        commented({ text: "plain comment, no files" }),
      ]),
    );
    expect(item.history[0]?.attachments).toBeUndefined();
    expect(item.history[1]?.attachments).toBeUndefined();
  });

  test("uncommitted upload parts and foreign references are not attachments", () => {
    const part = `${STORE}/11111111-2222-4333-8444-555555555555/.upload.part`;
    const item = parseItemDetail(
      envelope([commented({ text: `@${part} @${STORE}/not-a-uuid/file.txt` })]),
    );
    expect(item.history[0]?.attachments).toBeUndefined();
  });

  test("a quoted file reference with spaces reads as one attachment", () => {
    const item = parseItemDetail(envelope([commented({ text: `See @"${LOG_PATH}" now` })]));
    expect(item.history[0]?.attachments).toEqual([
      {
        id: "e5__0",
        kind: "file",
        name: "run.log",
        path: LOG_PATH,
        type: "text/plain",
        bytes: null,
      },
    ]);
  });

  test("findAttachment resolves by id; public detail strips store paths", () => {
    const item = parseItemDetail(
      envelope([
        commented({ text: "x", images: [{ path: SHOT_PATH, name: "shot.png", bytes: 3 }] }),
      ]),
    );
    expect(findAttachment(item, "e5__0")?.path).toBe(SHOT_PATH);
    expect(findAttachment(item, "e5__9")).toBeNull();
    const pub = publicItemDetail(item);
    expect(pub.history[0]?.attachments).toEqual([
      { id: "e5__0", kind: "image", name: "shot.png", type: "image/png", bytes: 3 },
    ]);
    expect(JSON.stringify(pub)).not.toContain("agent-session-attachments");
  });

  test("the fixture item carries one image and one file attachment", () => {
    const item = parseItemDetail(JSON.stringify(detailFixture.itm_att));
    const entry = item.history.find((h) => h.id === "e2");
    expect(entry?.attachments?.map((a) => [a.id, a.kind, a.name, a.type, a.bytes])).toEqual([
      ["e2__0", "image", "fixture-shot.png", "image/png", 1234],
      ["e2__1", "file", "fixture-log.txt", "text/plain", null],
    ]);
  });
});

describe("isStoredAttachmentPath", () => {
  test.each([
    [SHOT_PATH, true],
    [`${STORE}/11111111-2222-4333-8444-555555555555/.upload.part`, false],
    [`${STORE}/not-a-uuid/file.txt`, false],
    [`${STORE}/11111111-2222-4333-8444-555555555555/sub/file.txt`, false],
    ["/tmp/agent-session-attachments/file.txt", false],
    ["/etc/passwd", false],
  ])("%s reads as %s", (path, want) => {
    expect(isStoredAttachmentPath(path)).toBe(want);
  });
});

/** A spawned board server on a random port, with the env given by the test. */
interface Board {
  port: number;
  stop: () => void;
  stderrText: () => string;
}

const stoppers: (() => void)[] = [];

afterEach(() => {
  for (const stop of stoppers.splice(0)) stop();
});

async function startBoard(env: Record<string, string>): Promise<Board> {
  const port = 47_000 + Math.floor(Math.random() * 1_000);
  const proc = Bun.spawn(["bun", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), ORCA_BOARD_FIXTURE: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  let errText = "";
  const errReader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await errReader.read();
        if (done) return;
        errText += new TextDecoder().decode(value);
      }
    } catch {
      // The server went away; whatever was captured stays captured.
    }
  })();
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("orca-board on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const board: Board = { port, stop: () => proc.kill(), stderrText: () => errText };
  stoppers.push(board.stop);
  return board;
}

interface RawReply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function rawRequest(
  port: number,
  method: string,
  path: string,
  body: Buffer | undefined,
  host: string,
  extraHeaders: Record<string, string> = {},
): Promise<RawReply> {
  const headers: Record<string, string> = { host, ...extraHeaders };
  if (body) headers["content-length"] = String(body.length);
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const BOUNDARY = "----orca-board-test-boundary";

function multipartBody(filename: string, bytes: Uint8Array, type: string | null): Buffer {
  const head = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      (type ? `Content-Type: ${type}\r\n` : "") +
      "\r\n",
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  return Buffer.concat([head, Buffer.from(bytes), tail]);
}

const postAttachment = (
  board: Board,
  uid: string,
  opts: {
    filename?: string;
    bytes?: Uint8Array;
    type?: string | null;
    host?: string;
    origin?: string;
    contentType?: string;
    body?: Buffer;
  } = {},
) =>
  rawRequest(
    board.port,
    "POST",
    `/api/items/${uid}/attachments`,
    opts.body ??
      multipartBody(opts.filename ?? "shot.png", opts.bytes ?? PNG_BYTES, opts.type ?? "image/png"),
    opts.host ?? `127.0.0.1:${board.port}`,
    {
      ...(opts.origin ? { origin: opts.origin } : {}),
      "content-type": opts.contentType ?? `multipart/form-data; boundary=${BOUNDARY}`,
    },
  );

const getRaw = (board: Board, path: string, host?: string) =>
  rawRequest(board.port, "GET", path, undefined, host ?? `127.0.0.1:${board.port}`);

/**
 * Posts an oversize multipart body with no declared length, in slices, so the server must
 * cut it off mid-stream. Resolves with the server's early response even if the socket
 * closes while the client is still writing.
 */
function postChunkedOversize(board: Board, uid: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const head = Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\n` +
        "Content-Type: application/octet-stream\r\n\r\n",
    );
    const payload = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1024 * 1024 + 512 * 1024, 0x61);
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (status: number) => {
      if (settled) return;
      settled = true;
      resolve({ status, body: Buffer.concat(chunks).toString() });
    };
    const req = request(
      {
        host: "127.0.0.1",
        port: board.port,
        path: `/api/items/${uid}/attachments`,
        method: "POST",
        headers: {
          host: `127.0.0.1:${board.port}`,
          "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
          "transfer-encoding": "chunked",
        },
      },
      (res) => {
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => finish(res.statusCode ?? 0));
      },
    );
    req.on("error", () => finish(0));
    req.write(head);
    const slice = 256 * 1024;
    for (let at = 0; at < payload.length; at += slice) {
      try {
        req.write(payload.subarray(at, at + slice));
      } catch {
        break;
      }
      if (settled) break;
    }
    try {
      req.end(Buffer.from(`\r\n--${BOUNDARY}--\r\n`));
    } catch {
      // The server already answered and closed; the response above settles the test.
    }
    setTimeout(() => finish(0), 20_000).unref?.();
  });
}

function argBlocks(text: string): string[][] {
  return text
    .split("---\n")
    .map((block) => block.split("\n").filter(Boolean))
    .filter((block) => block.length > 0);
}

/** A fake `orca` for one atlas item: comment requires the owner session and captures the file. */
async function writeFakeOrca(
  dir: string,
  opts: { commentExit?: number; commentStderr?: string } = {},
): Promise<{
  cli: string;
  argsFile: string;
  capturedFile: string;
  filePathFile: string;
  storePath: string;
  storeBytes: Uint8Array;
}> {
  const argsFile = join(dir, "orca-args.txt");
  const capturedFile = join(dir, "captured.bin");
  const filePathFile = join(dir, "file-path.txt");
  await writeFile(argsFile, "");
  const storePath = join(
    dir,
    "agent-session-attachments",
    "33333333-4444-4555-8666-777777777777",
    "shot.png",
  );
  const storeBytes = new Uint8Array([...PNG_BYTES, 0x73, 0x74, 0x6f, 0x72, 0x65, 0x64]);
  await mkdir(dirname(storePath), { recursive: true });
  await writeFile(storePath, storeBytes);
  const showReply = JSON.stringify({
    ok: true,
    result: {
      item: {
        uid: "itm_att2",
        number: 55,
        owner: { name: "atlas" },
        title: "Has a screenshot",
        status: "in_progress",
        links: [],
        version: 4,
      },
      events: [
        {
          id: "e5",
          kind: "commented",
          actor: { kind: "bot", botId: "bot_atlas" },
          data: {
            text: "shot",
            images: [{ path: storePath, name: "shot.png", bytes: storeBytes.length }],
          },
          at: 1_700_000_000_000,
        },
      ],
    },
  });
  const cli = join(dir, "fake-orca");
  await writeFile(
    cli,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> '${argsFile}'`,
      `printf '%s\\n' '---' >> '${argsFile}'`,
      'case " $* " in',
      '  *"bot item comment"*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "atlas-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      "    prev=''; for a in \"$@\"; do if [ \"$prev\" = '--file' ]; then",
      `      printf '%s' "$a" > '${filePathFile}'; cp "$a" '${capturedFile}'; fi; prev="$a"; done`,
      ...(opts.commentStderr ? [`    printf '%s\\n' '${opts.commentStderr}' >&2`] : []),
      ...(opts.commentExit ? [`    exit ${opts.commentExit}`] : []),
      `    printf '%s\\n' '{"ok":true,"result":{"eventId":"e77"}}'`,
      "    ;;",
      '  *"bot chats"*)',
      `    printf '%s\\n' '{"ok":true,"result":{"chats":[{"id":"atlas-home-session","home":true,"homeOf":"owner","closed":false}]}}'`,
      "    ;;",
      '  *" item show "*)',
      `    case " $* " in *itm_att2*) printf '%s\\n' '${showReply}' ;; *) printf '%s\\n' '{"ok":false,"error":{"code":"not_found","message":"No such item."}}' ;; esac`,
      "    ;;",
      "  *)",
      `    printf '%s\\n' '{"ok":true,"result":{"bots":[{"name":"atlas"}]}}'`,
      "    ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(cli, 0o755);
  return { cli, argsFile, capturedFile, filePathFile, storePath, storeBytes };
}

const commentBlocks = async (argsFile: string) =>
  argBlocks(await readFile(argsFile, "utf8")).filter((b) => b.includes("comment"));

describe("POST /api/items/:uid/attachments with a stubbed orca executable", () => {
  test("records the file on the item as the owner chat and answers with its identity", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const fake = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: fake.cli });
      const payload = new Uint8Array([...PNG_BYTES, ...new TextEncoder().encode("SECRET-MARKER")]);
      const reply = await postAttachment(board, "itm_att2", {
        filename: "../../evil/shot.png",
        bytes: payload,
      });
      expect(reply.status).toBe(201);
      expect(JSON.parse(reply.body.toString())).toEqual({
        ok: true,
        eventId: "e77",
        attachmentId: "e77__0",
        filename: "shot.png",
        type: "image/png",
        size: payload.length,
      });
      expect(new Uint8Array(await readFile(fake.capturedFile))).toEqual(payload);
      const blocks = await commentBlocks(fake.argsFile);
      expect(blocks).toHaveLength(1);
      const block = blocks[0] as string[];
      const fileAt = block.indexOf("--file");
      expect(block.slice(0, fileAt)).toEqual(["bot", "item", "comment", "--id", "itm_att2"]);
      expect(block[fileAt + 2]).toBe("--json");
      expect(block).toHaveLength(fileAt + 3);
      // The temporary upload is gone once the call is done.
      const tempPath = await readFile(fake.filePathFile, "utf8");
      expect(existsSync(tempPath)).toBe(false);
      expect(existsSync(dirname(tempPath))).toBe(false);
      expect(reply.body.toString()).not.toContain("SECRET-MARKER");
      expect(board.stderrText()).not.toContain("SECRET-MARKER");
      expect(reply.body.toString()).not.toContain("atlas-home-session");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("guards reject foreign origins, non-multipart bodies and foreign hosts before any write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const fake = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: fake.cli });
      expect(
        (await postAttachment(board, "itm_att2", { origin: "https://evil.example" })).status,
      ).toBe(403);
      expect(
        (
          await postAttachment(board, "itm_att2", {
            contentType: "application/json",
            body: Buffer.from("{}"),
          })
        ).status,
      ).toBe(415);
      expect(
        (await postAttachment(board, "itm_att2", { host: `evil.example:${board.port}` })).status,
      ).toBe(403);
      expect(await commentBlocks(fake.argsFile)).toHaveLength(0);

      const sameOrigin = await postAttachment(board, "itm_att2", {
        origin: `http://127.0.0.1:${board.port}`,
      });
      expect(sameOrigin.status).toBe(201);
      expect(await commentBlocks(fake.argsFile)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses a missing item, an invalid id, a missing file and an over-cap file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const fake = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: fake.cli });
      expect((await postAttachment(board, "itm_missing", {})).status).toBe(404);
      expect((await postAttachment(board, "--help", {})).status).toBe(400);
      const noFile = Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhi\r\n--${BOUNDARY}--\r\n`,
      );
      expect((await postAttachment(board, "itm_att2", { body: noFile })).status).toBe(400);
      const big = postAttachment(board, "itm_att2", {
        filename: "big.bin",
        bytes: new Uint8Array(MAX_ATTACHMENT_BYTES + 1),
        type: "application/octet-stream",
      });
      expect((await big).status).toBe(413);
      expect(await commentBlocks(fake.argsFile)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a storage failure stays generic, logs only fixed codes and cleans up", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const fake = await writeFakeOrca(dir, {
        commentExit: 1,
        commentStderr: "boom SECRET-MARKER atlas-home-session http://x.test/y",
      });
      const board = await startBoard({ ORCA_CLI: fake.cli });
      const payload = new Uint8Array([...PNG_BYTES, ...new TextEncoder().encode("SECRET-MARKER")]);
      const reply = await postAttachment(board, "itm_att2", { bytes: payload });
      expect(reply.status).toBe(502);
      expect(JSON.parse(reply.body.toString())).toEqual({
        ok: false,
        error: "Could not attach the file. Try again.",
      });
      const expected = "[orca-board] attachment_failed stage=record code=exit exit=1";
      const deadline = Date.now() + 5_000;
      while (!board.stderrText().includes(expected) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      const line = board
        .stderrText()
        .split("\n")
        .find((l) => l.includes("attachment_failed"));
      expect(line).toBe(expected);
      for (const secret of ["boom", "SECRET-MARKER", "atlas-home-session", "x.test"]) {
        expect(line).not.toContain(secret);
        expect(reply.body.toString()).not.toContain(secret);
      }
      const tempPath = await readFile(fake.filePathFile, "utf8");
      expect(existsSync(tempPath)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("GET /api/items/:uid/attachments/:attachmentId with a stubbed orca executable", () => {
  test("serves the stored bytes for a validated pair and hides the store path in detail", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const fake = await writeFakeOrca(dir);
      const board = await startBoard({
        ORCA_CLI: fake.cli,
        ORCA_BOARD_ATTACHMENT_STORE: join(dir, "agent-session-attachments"),
      });
      const detail = await getRaw(board, "/api/items/itm_att2");
      expect(detail.status).toBe(200);
      const detailBody = detail.body.toString();
      expect(detailBody).not.toContain("agent-session-attachments");
      const parsed = JSON.parse(detailBody);
      expect(parsed.item.history[0].attachments).toEqual([
        {
          id: "e5__0",
          kind: "image",
          name: "shot.png",
          type: "image/png",
          bytes: fake.storeBytes.length,
        },
      ]);

      const bytes = await getRaw(board, "/api/items/itm_att2/attachments/e5__0");
      expect(bytes.status).toBe(200);
      expect(bytes.headers["content-type"]).toBe("image/png");
      expect([...bytes.body]).toEqual([...fake.storeBytes]);

      expect((await getRaw(board, "/api/items/itm_att2/attachments/e5__9")).status).toBe(404);
      expect((await getRaw(board, "/api/items/itm_missing/attachments/e5__0")).status).toBe(404);
      expect((await getRaw(board, "/api/items/itm_att2/attachments/..%2F..%2Fsecret")).status).toBe(
        404,
      );
      expect(
        (await getRaw(board, "/api/items/itm_att2/attachments/e5__0", `evil.example:${board.port}`))
          .status,
      ).toBe(403);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** A fake `orca` (a Bun script) whose comment copies the file into the stub store. */
async function writeRoundTripOrca(dir: string): Promise<{
  cli: string;
  argsFile: string;
  storeRoot: string;
}> {
  const argsFile = join(dir, "orca-args.txt");
  await writeFile(argsFile, "");
  const storeRoot = join(dir, "store", "agent-session-attachments");
  const uuidDir = join(storeRoot, "44444444-5555-4666-8777-888888888888");
  const marker = join(dir, "stored-name.txt");
  const pathFile = join(dir, "stored-path.txt");
  const item = {
    uid: "itm_rt",
    number: 56,
    owner: { name: "atlas" },
    title: "Round trip",
    status: "in_progress",
    links: [],
    version: 4,
  };
  const cli = join(dir, "fake-orca");
  await writeFile(
    cli,
    [
      "#!/usr/bin/env bun",
      'import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";',
      'import { basename, join } from "node:path";',
      `const argsFile = ${JSON.stringify(argsFile)};`,
      `const uuidDir = ${JSON.stringify(uuidDir)};`,
      `const marker = ${JSON.stringify(marker)};`,
      `const pathFile = ${JSON.stringify(pathFile)};`,
      `const item = ${JSON.stringify(item)};`,
      "const args = process.argv.slice(2);",
      'appendFileSync(argsFile, args.join("\\n") + "\\n---\\n");',
      'if (args[0] === "bot" && args[1] === "chats") {',
      '  console.log(JSON.stringify({ ok: true, result: { chats: [{ id: "atlas-home-session", home: true, homeOf: "owner", closed: false }] } }));',
      '} else if (args[2] === "comment") {',
      '  if (process.env.ORCA_AGENT_SESSION_ID !== "atlas-home-session") { console.error("missing caller session"); process.exit(42); }',
      "  const file = args[args.indexOf('--file') + 1];",
      "  const name = basename(file);",
      "  mkdirSync(uuidDir, { recursive: true });",
      "  const dest = join(uuidDir, name);",
      "  copyFileSync(file, dest);",
      "  writeFileSync(marker, name);",
      "  writeFileSync(pathFile, dest);",
      '  console.log(JSON.stringify({ ok: true, result: { eventId: "e5" } }));',
      '} else if (args[2] === "show") {',
      "  const base = { id: 'e1', kind: 'made', actor: { kind: 'bot', botId: 'bot_atlas' }, data: { title: 'Round trip', status: 'in_progress' }, at: 1700000000000 };",
      "  const events = [base];",
      "  if (existsSync(marker)) {",
      "    const name = readFileSync(marker, 'utf8');",
      "    const stored = readFileSync(pathFile, 'utf8');",
      "    const bytes = statSync(stored).size;",
      "    const data = /\\.(png|jpe?g|gif|webp)$/i.test(name)",
      "      ? { text: 'file', images: [{ path: stored, name, bytes }] }",
      "      : { text: 'file\\n\\n@' + stored };",
      "    events.push({ id: 'e5', kind: 'commented', actor: { kind: 'bot', botId: 'bot_atlas' }, data, at: 1700000001000 });",
      "  }",
      "  console.log(JSON.stringify({ ok: true, result: { item, events } }));",
      "} else {",
      '  console.log(JSON.stringify({ ok: true, result: { bots: [{ name: "atlas" }] } }));',
      "}",
      "",
    ].join("\n"),
  );
  await chmod(cli, 0o755);
  return { cli, argsFile, storeRoot };
}

/** A fake `orca` serving fixed per-item show replies: `shows[uid]` is the full stdout. */
async function writeStaticOrca(
  dir: string,
  shows: Record<string, string>,
): Promise<{ cli: string; argsFile: string }> {
  const argsFile = join(dir, "orca-args.txt");
  await writeFile(argsFile, "");
  const cli = join(dir, "fake-orca");
  await writeFile(
    cli,
    [
      "#!/usr/bin/env bun",
      'import { appendFileSync } from "node:fs";',
      `const argsFile = ${JSON.stringify(argsFile)};`,
      `const shows = ${JSON.stringify(shows)};`,
      "const args = process.argv.slice(2);",
      'appendFileSync(argsFile, args.join("\\n") + "\\n---\\n");',
      'if (args[1] === "chats") {',
      '  console.log(JSON.stringify({ ok: true, result: { chats: [{ id: "atlas-home-session", home: true, homeOf: "owner", closed: false }] } }));',
      '} else if (args[2] === "show") {',
      "  const id = args[args.indexOf('--id') + 1];",
      "  console.log(shows[id] ?? JSON.stringify({ ok: false, error: { code: 'not_found', message: 'No such item.' } }));",
      "} else {",
      '  console.log(JSON.stringify({ ok: true, result: { bots: [{ name: "atlas" }] } }));',
      "}",
      "",
    ].join("\n"),
  );
  await chmod(cli, 0o755);
  return { cli, argsFile };
}

const showReply = (uid: string, events: unknown[]) =>
  JSON.stringify({
    ok: true,
    result: {
      item: {
        uid,
        number: 57,
        owner: { name: "atlas" },
        title: "Stub",
        status: "in_progress",
        links: [],
        version: 4,
      },
      events,
    },
  });

const commentedEvent = (data: Record<string, unknown>) => ({
  id: "e5",
  kind: "commented",
  actor: { kind: "bot", botId: "bot_atlas" },
  data,
  at: 1_700_000_000_000,
});

describe("attachment round trip through the stubbed CLI store", () => {
  test("a PNG written by the comment call reads back inline, byte for byte", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const fake = await writeRoundTripOrca(dir);
      const board = await startBoard({
        ORCA_CLI: fake.cli,
        ORCA_BOARD_ATTACHMENT_STORE: fake.storeRoot,
      });
      const payload = new Uint8Array([...PNG_BYTES, 0x72, 0x74]);
      const posted = await postAttachment(board, "itm_rt", { bytes: payload });
      expect(posted.status).toBe(201);
      expect(JSON.parse(posted.body.toString()).attachmentId).toBe("e5__0");
      const read = await getRaw(board, "/api/items/itm_rt/attachments/e5__0");
      expect(read.status).toBe(200);
      expect([...read.body]).toEqual([...payload]);
      expect(read.headers["content-type"]).toBe("image/png");
      expect(String(read.headers["content-disposition"])).toContain("inline;");
      expect(read.headers["x-content-type-options"]).toBe("nosniff");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an HTML file written by the comment call reads back as a download, never inline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const fake = await writeRoundTripOrca(dir);
      const board = await startBoard({
        ORCA_CLI: fake.cli,
        ORCA_BOARD_ATTACHMENT_STORE: fake.storeRoot,
      });
      const payload = new TextEncoder().encode("<html><script>evil()</script></html>");
      const posted = await postAttachment(board, "itm_rt", {
        filename: "page.html",
        bytes: payload,
        type: "text/html",
      });
      expect(posted.status).toBe(201);
      const read = await getRaw(board, "/api/items/itm_rt/attachments/e5__0");
      expect(read.status).toBe(200);
      expect([...read.body]).toEqual([...payload]);
      expect(read.headers["content-type"]).toBe("application/octet-stream");
      expect(String(read.headers["content-disposition"]).startsWith("attachment;")).toBe(true);
      expect(read.headers["x-content-type-options"]).toBe("nosniff");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("forged attachment references read no bytes", () => {
  test("outside text refs, segment-anywhere paths, and symlink escapes all refuse", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const root = join(dir, "agent-session-attachments");
      const uuidIn = "11111111-2222-4333-8444-555555555555";
      const uuidElse = "22222222-3333-4444-8555-666666666666";
      const secret = new TextEncoder().encode("SECRET-OUTSIDE");
      const outsidePath = join(dir, "secret.txt");
      await writeFile(outsidePath, secret);
      const segPath = join(dir, "elsewhere", "agent-session-attachments", uuidElse, "evil.png");
      await mkdir(dirname(segPath), { recursive: true });
      await writeFile(segPath, new Uint8Array([...PNG_BYTES, 0x53]));
      const linkPath = join(root, uuidIn, "link.png");
      await mkdir(dirname(linkPath), { recursive: true });
      await symlink(outsidePath, linkPath);
      const forged = showReply("itm_forged", [
        commentedEvent({
          text: `see @${outsidePath} please`,
          images: [
            { path: segPath, name: "evil.png", bytes: 9 },
            { path: linkPath, name: "link.png", bytes: secret.length },
          ],
        }),
      ]);
      const other = showReply("itm_other", [
        {
          id: "e1",
          kind: "made",
          actor: { kind: "bot", botId: "bot_atlas" },
          data: { title: "Other", status: "in_progress" },
          at: 1_700_000_000_000,
        },
      ]);
      const fake = await writeStaticOrca(dir, { itm_forged: forged, itm_other: other });
      const board = await startBoard({
        ORCA_CLI: fake.cli,
        ORCA_BOARD_ATTACHMENT_STORE: root,
      });
      const detail = await getRaw(board, "/api/items/itm_forged");
      const parsed = JSON.parse(detail.body.toString());
      // Only the two committed-shape image entries list; the outside text ref never does.
      expect(parsed.item.history[0].attachments.map((a: { name: string }) => a.name)).toEqual([
        "evil.png",
        "link.png",
      ]);
      for (const id of ["e5__0", "e5__1"]) {
        const read = await getRaw(board, `/api/items/itm_forged/attachments/${id}`);
        expect(read.status).toBe(404);
        expect(read.headers["x-content-type-options"]).toBe("nosniff");
        expect(read.body.toString()).not.toContain("SECRET-OUTSIDE");
      }
      // An attachment id minted under one item reads nothing under another item.
      const cross = await getRaw(board, "/api/items/itm_other/attachments/e5__0");
      expect(cross.status).toBe(404);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveStoredAttachment", () => {
  test("a missing root retries next read, and dot-segment paths never qualify", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    const root = join(dir, "agent-session-attachments");
    const uuid = "11111111-2222-4333-8444-555555555555";
    const candidate = `${root}/${uuid}/shot.png`;
    const previous = process.env.ORCA_BOARD_ATTACHMENT_STORE;
    process.env.ORCA_BOARD_ATTACHMENT_STORE = root;
    try {
      // Root does not exist yet: plain failure, and the failure is not cached.
      await expect(resolveStoredAttachment(candidate)).resolves.toBeNull();
      await mkdir(join(root, uuid), { recursive: true });
      await writeFile(candidate, PNG_BYTES);
      // The same lookup now succeeds with no restart.
      await expect(resolveStoredAttachment(candidate)).resolves.toBe(await realpath(candidate));
      // Dot segments and relative paths never qualify, even resolving inside the root.
      for (const bad of [
        `${root}/${uuid}/./shot.png`,
        `${root}/${uuid}/../${uuid}/shot.png`,
        `${root}/${uuid}/shot.png/.`,
        `${root}/./${uuid}/shot.png`,
        `agent-session-attachments/${uuid}/shot.png`,
      ]) {
        await expect(resolveStoredAttachment(bad)).resolves.toBeNull();
      }
    } finally {
      if (previous === undefined) delete process.env.ORCA_BOARD_ATTACHMENT_STORE;
      else process.env.ORCA_BOARD_ATTACHMENT_STORE = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("unicode attachment names", () => {
  test("a unicode filename downloads with both header forms and never throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const root = join(dir, "agent-session-attachments");
      const name = "café-日本.png";
      const stored = join(root, "33333333-4444-4555-8666-777777777777", name);
      await mkdir(dirname(stored), { recursive: true });
      await writeFile(stored, PNG_BYTES);
      const show = showReply("itm_uni", [
        commentedEvent({ text: "shot", images: [{ path: stored, name, bytes: PNG_BYTES.length }] }),
      ]);
      const fake = await writeStaticOrca(dir, { itm_uni: show });
      const board = await startBoard({
        ORCA_CLI: fake.cli,
        ORCA_BOARD_ATTACHMENT_STORE: root,
      });
      const read = await getRaw(board, "/api/items/itm_uni/attachments/e5__0");
      expect(read.status).toBe(200);
      const disposition = String(read.headers["content-disposition"]);
      expect(disposition).toContain('filename="caf_-__.png"');
      expect(disposition).toContain("filename*=UTF-8''caf%C3%A9-%E6%97%A5%E6%9C%AC.png");
      expect([...read.body]).toEqual([...PNG_BYTES]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a lone-surrogate host filename reads back with safe header forms", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const root = join(dir, "agent-session-attachments");
      const stored = join(root, "33333333-4444-4555-8666-777777777777", "shot.png");
      await mkdir(dirname(stored), { recursive: true });
      await writeFile(stored, PNG_BYTES);
      const name = "bad\uD800.png";
      const show = showReply("itm_uni", [
        commentedEvent({ text: "shot", images: [{ path: stored, name, bytes: PNG_BYTES.length }] }),
      ]);
      const fake = await writeStaticOrca(dir, { itm_uni: show });
      const board = await startBoard({
        ORCA_CLI: fake.cli,
        ORCA_BOARD_ATTACHMENT_STORE: root,
      });
      const read = await getRaw(board, "/api/items/itm_uni/attachments/e5__0");
      expect(read.status).toBe(200);
      const disposition = String(read.headers["content-disposition"]);
      expect(disposition).toContain('filename="bad_.png"');
      expect(disposition).toContain("filename*=UTF-8''bad%EF%BF%BD.png");
      expect(read.headers["x-content-type-options"]).toBe("nosniff");
      expect([...read.body]).toEqual([...PNG_BYTES]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("chunked upload streaming cap", () => {
  test("a chunked oversize body is refused mid-stream and never reaches the CLI", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
    try {
      const fake = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: fake.cli });
      const reply = await postChunkedOversize(board, "itm_att2");
      expect(reply.status).toBe(413);
      expect(JSON.parse(reply.body).error).toContain("too large");
      expect(await commentBlocks(fake.argsFile)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("fixture-mode attachments with no CLI at all", () => {
  test("serves made-up image and file bytes, and round-trips an upload in memory", async () => {
    const board = await startBoard({
      ORCA_BOARD_FIXTURE: "fixtures/items.json",
      ORCA_CLI: "/nonexistent-orca-for-fixture-test",
    });
    const detail = await getRaw(board, "/api/items/itm_att");
    expect(detail.status).toBe(200);
    const parsed = JSON.parse(detail.body.toString());
    expect(parsed.item.history.find((h: { id: string }) => h.id === "e2").attachments).toEqual([
      { id: "e2__0", kind: "image", name: "fixture-shot.png", type: "image/png", bytes: 1234 },
      { id: "e2__1", kind: "file", name: "fixture-log.txt", type: "text/plain", bytes: null },
    ]);
    // Structured attachments carry no store path. (The comment text itself names the
    // fixture file reference, exactly as a real comment's text does.)
    for (const att of parsed.item.history.find((h: { id: string }) => h.id === "e2").attachments) {
      expect(att).not.toHaveProperty("path");
    }

    const image = await getRaw(board, "/api/items/itm_att/attachments/e2__0");
    expect(image.status).toBe(200);
    expect(image.headers["content-type"]).toBe("image/png");
    expect([...image.body.slice(0, 8)]).toEqual([...PNG_BYTES.slice(0, 8)]);

    const file = await getRaw(board, "/api/items/itm_att/attachments/e2__1");
    expect(file.status).toBe(200);
    expect(file.body.toString()).toBe("Fixture attachment contents.\n");

    const textBytes = new TextEncoder().encode("uploaded in fixture mode");
    const uploaded = await postAttachment(board, "itm_att", {
      filename: "notes.txt",
      bytes: textBytes,
      type: "text/plain",
    });
    expect(uploaded.status).toBe(201);
    const body = JSON.parse(uploaded.body.toString());
    expect(body.ok).toBe(true);
    expect(body.filename).toBe("notes.txt");
    const back = await getRaw(board, `/api/items/itm_att/attachments/${body.attachmentId}`);
    expect(back.status).toBe(200);
    expect(back.body.toString()).toBe("uploaded in fixture mode");

    // A fresh detail read (what a page reload does) still lists the upload: fixture
    // uploads persist in this server process's memory, appended to the item's history.
    const reloaded = await getRaw(board, "/api/items/itm_att");
    const again = JSON.parse(reloaded.body.toString());
    const entry = again.item.history.find((h: { attachments?: { id: string }[] }) =>
      h.attachments?.some((a) => a.id === body.attachmentId),
    );
    expect(entry?.attachments).toEqual([
      { id: body.attachmentId, kind: "file", name: "notes.txt", type: "text/plain", bytes: 24 },
    ]);
  });
});
