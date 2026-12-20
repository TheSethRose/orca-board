import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import detailFixture from "../fixtures/item-detail.json";
import { AnswerFailedError, AnswerWakeError, answerItem, parseAnswerInput } from "../src/answer";
import { MAX_ANSWER_LENGTH, normalizeItem, parsePendingQuestion } from "../src/board";
import { sendAnswer } from "../src/client/answer";
import { parseItemDetail } from "../src/detail";
import { CliError, type Runner } from "../src/orca";

const realQuestion = {
  eventId: "e275",
  text: "Throwaway item for testing answers on board cards.\n\nWhich test option should the board submit?\n   - First test option\n   - Second test option",
  gist: "Throwaway item for testing answers on board cards.",
  decisions: [
    {
      question: "Which test option should the board submit?",
      replies: [
        { label: "First test option", recommended: false },
        { label: "Second test option", recommended: false },
      ],
    },
  ],
};

describe("parsePendingQuestion", () => {
  test("reads the prompt and option labels from the real list/detail shape", () => {
    expect(parsePendingQuestion(realQuestion)).toEqual({
      prompt: "Which test option should the board submit?",
      options: ["First test option", "Second test option"],
    });
  });

  test("reads non-question values as no question", () => {
    for (const raw of [null, undefined, "nope", 42, [], {}]) {
      expect(parsePendingQuestion(raw)).toBeNull();
    }
  });

  test("a decision without a prompt reads as no question", () => {
    expect(parsePendingQuestion({ decisions: [{ replies: [{ label: "A" }] }] })).toBeNull();
    expect(parsePendingQuestion({ decisions: [] })).toBeNull();
    expect(parsePendingQuestion({ decisions: "nope" })).toBeNull();
  });

  test("options are the reply labels, string replies included, duplicates dropped", () => {
    expect(
      parsePendingQuestion({
        decisions: [
          {
            question: "Pick one?",
            replies: ["Alpha", { label: "Beta" }, { label: "Alpha" }, { nope: 1 }, " "],
          },
        ],
      }),
    ).toEqual({ prompt: "Pick one?", options: ["Alpha", "Beta"] });
  });

  test("several decisions join their prompts and combine their options", () => {
    expect(
      parsePendingQuestion({
        decisions: [
          { question: "First?", replies: [{ label: "A" }] },
          { question: "Second?", replies: [{ label: "B" }] },
        ],
      }),
    ).toEqual({ prompt: "First?\nSecond?", options: ["A", "B"] });
  });

  test("a question with no replies keeps its prompt and no options", () => {
    expect(parsePendingQuestion({ decisions: [{ question: "Why?" }] })).toEqual({
      prompt: "Why?",
      options: [],
    });
  });

  test("options are capped at ten", () => {
    const replies = Array.from({ length: 12 }, (_, i) => ({ label: `Opt ${i}` }));
    const parsed = parsePendingQuestion({ decisions: [{ question: "Pick?", replies }] });
    expect(parsed?.options).toHaveLength(10);
  });
});

describe("question fields on items and details", () => {
  test("normalizeItem carries the pending question from list replies", () => {
    const item = normalizeItem({
      uid: "itm_q",
      number: 3,
      title: "Needs a pick",
      status: "needs_you",
      owner: { name: "atlas" },
      links: [],
      question: realQuestion,
    });
    expect(item?.question).toEqual({
      prompt: "Which test option should the board submit?",
      options: ["First test option", "Second test option"],
    });
    const bare = normalizeItem({ uid: "itm_b", status: "planned", question: null });
    expect(bare?.question).toBeNull();
  });

  test("parseItemDetail carries the pending question from detail replies", () => {
    const item = parseItemDetail(JSON.stringify(detailFixture.itm_101));
    expect(item.question).toEqual({ prompt: "Which headline?", options: ["Option A", "Option B"] });
  });
});

describe("parseAnswerInput", () => {
  test("trims the answer", () => {
    expect(parseAnswerInput({ answer: "  First test option  " })).toEqual({
      answer: "First test option",
    });
  });

  test.each([{}, { answer: "" }, { answer: "   " }, { answer: 42 }, null, "nope"])(
    "rejects %p",
    (value) => {
      expect(() => parseAnswerInput(value)).toThrow();
    },
  );

  test("an answer at the cap passes and one over it does not", () => {
    expect(parseAnswerInput({ answer: "x".repeat(MAX_ANSWER_LENGTH) })).toEqual({
      answer: "x".repeat(MAX_ANSWER_LENGTH),
    });
    expect(() => parseAnswerInput({ answer: "x".repeat(MAX_ANSWER_LENGTH + 1) })).toThrow(
      /too long/,
    );
  });
});

function fakeRunner(reply: {
  stdout: string;
  code?: number;
  stderr?: string;
  wakeExit?: number;
  wakeStderr?: string;
  wakeStdout?: string;
}): {
  run: Runner;
  calls: string[][];
  envs: (Record<string, string> | undefined)[];
} {
  const calls: string[][] = [];
  const envs: (Record<string, string> | undefined)[] = [];
  const run: Runner = async (args, _signal, env) => {
    calls.push(args);
    envs.push(env);
    if (args[0] === "orchestration") {
      return {
        stdout: reply.wakeStdout ?? JSON.stringify({ ok: true, result: { messageId: "msg_1" } }),
        stderr: reply.wakeStderr ?? "",
        code: reply.wakeExit ?? 0,
      };
    }
    if (args[0] === "bot" && args[1] === "chats") {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            chats: [{ id: "atlas-home-session", home: true, homeOf: "owner", closed: false }],
          },
        }),
        stderr: "",
        code: 0,
      };
    }
    return { stdout: reply.stdout, stderr: reply.stderr ?? "", code: reply.code ?? 0 };
  };
  return { run, calls, envs };
}

describe("answerItem", () => {
  const target = { uid: "itm_ans", owner: "atlas", number: 12, answer: "First test option" };

  test("looks up the owner's home chat, sets the comment as that chat, then mails the bot", async () => {
    const { run, calls, envs } = fakeRunner({
      stdout: JSON.stringify({ ok: true, result: { item: { uid: "itm_ans" } } }),
    });
    await answerItem(run, target);
    expect(calls).toEqual([
      ["bot", "chats", "--bot", "atlas", "--json"],
      [
        "bot",
        "item",
        "set",
        "--id",
        "itm_ans",
        "--comment",
        "First test option",
        "--status",
        "in-progress",
        "--json",
      ],
      [
        "orchestration",
        "send",
        "--to",
        "bot:atlas",
        "--item",
        "12",
        "--type",
        "handoff",
        "--subject",
        "Answer recorded on item #12",
        "--body",
        'The pending question on item #12 was answered from the board: "First test option". The item is back In progress with the answer recorded as a comment.',
        "--json",
      ],
    ]);
    // Only the item write names the caller session; the read and the mail need none.
    expect(envs[0]).toBeUndefined();
    expect(envs[1]).toEqual({ ORCA_AGENT_SESSION_ID: "atlas-home-session" });
    expect(envs[2]).toBeUndefined();
  });

  test("a failed wake mail throws AnswerWakeError with the answer already recorded", async () => {
    const { run, calls } = fakeRunner({
      stdout: JSON.stringify({ ok: true, result: { item: { uid: "itm_ans" } } }),
      wakeExit: 1,
      wakeStderr: "mail boom http://x.test/y First test option",
    });
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerWakeError);
    const detail = (error as AnswerWakeError).detail ?? "";
    expect(detail).toBe("mail boom [url] [redacted]");
    expect((error as AnswerWakeError).stage).toBe("wake");
    expect((error as AnswerWakeError).exitCode).toBe(1);
    // The item write happened before the failed mail.
    expect(calls).toHaveLength(3);
    expect(calls[1]?.[1]).toBe("item");
  });

  test("an ok:false wake reply is a wake failure, not a record failure", async () => {
    const { run } = fakeRunner({
      stdout: JSON.stringify({ ok: true, result: { item: { uid: "itm_ans" } } }),
      wakeStdout: JSON.stringify({ ok: false, error: { message: "no mailbox" } }),
    });
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerWakeError);
    expect((error as AnswerWakeError).detail).toBe("no mailbox");
  });

  test("exit 0 with unreadable output still counts as recorded", async () => {
    const { run } = fakeRunner({ stdout: "recorded" });
    await expect(answerItem(run, target)).resolves.toBeUndefined();
  });

  test("an ok:false reply at exit 0 is a definite failure", async () => {
    const { run } = fakeRunner({
      stdout: JSON.stringify({ ok: false, error: { message: "nope" } }),
    });
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerFailedError);
    expect((error as AnswerFailedError).detail).toBe("nope");
    expect((error as AnswerFailedError).stage).toBe("item answer");
    expect((error as AnswerFailedError).exitCode).toBe(0);
  });

  test("a failed exit sanitizes the session id, a URL and the answer out of the detail", async () => {
    const { run } = fakeRunner({
      stdout: "",
      code: 1,
      stderr: "boom atlas-home-session http://x.test/y First test option\nnext line",
    });
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerFailedError);
    const detail = (error as AnswerFailedError).detail ?? "";
    expect(detail).toBe("boom [redacted] [url] [redacted] next line");
    expect((error as Error).message).not.toContain("First test option");
  });

  test("when the chats lookup fails, no item set is attempted", async () => {
    const calls: string[][] = [];
    const run: Runner = async (args) => {
      calls.push(args);
      return { stdout: "", stderr: "chats boom", code: 2 };
    };
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerFailedError);
    expect((error as AnswerFailedError).stage).toBe("chat lookup");
    expect((error as AnswerFailedError).exitCode).toBe(2);
    expect(calls).toEqual([["bot", "chats", "--bot", "atlas", "--json"]]);
  });

  test("a spawn failure carries only the safe error code and the spawn stage", async () => {
    const run: Runner = async () => {
      throw new CliError("Could not start the Orca CLI (`/secret/path/orca`).", "ENOENT");
    };
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerFailedError);
    expect((error as AnswerFailedError).stage).toBe("spawn");
    expect((error as AnswerFailedError).detail).toBe("ENOENT");
  });

  test("free text goes through the same set call as an option label", async () => {
    const { run, calls } = fakeRunner({ stdout: JSON.stringify({ ok: true, result: {} }) });
    await answerItem(run, { ...target, answer: "My own words here" });
    expect(calls[1]).toContain("My own words here");
  });
});

describe("sendAnswer", () => {
  const stubFetch = (reply: { ok: boolean; status: number; body: unknown }) => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return {
        ok: reply.ok,
        status: reply.status,
        json: async () => {
          if (typeof reply.body === "string") throw new SyntaxError("not json");
          return reply.body;
        },
      } as Response;
    }) as typeof fetch;
    return { fetchFn, seen };
  };

  test("posts the answer as JSON to the item's answers path", async () => {
    const { fetchFn, seen } = stubFetch({ ok: true, status: 200, body: { ok: true } });
    await expect(sendAnswer(fetchFn, "itm_ans", "Red")).resolves.toEqual({ ok: true });
    expect(seen[0]?.url).toBe("/api/items/itm_ans/answers");
    expect(seen[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ answer: "Red" });
  });

  test("a refusal comes back as its plain error, so the caller keeps the typed text", async () => {
    const { fetchFn } = stubFetch({
      ok: false,
      status: 502,
      body: { ok: false, error: "Could not send the answer. Try again." },
    });
    await expect(sendAnswer(fetchFn, "itm_ans", "Red")).resolves.toEqual({
      ok: false,
      error: "Could not send the answer. Try again.",
    });
  });

  test("a non-JSON reply and a dead server both read as not sent", async () => {
    const { fetchFn } = stubFetch({ ok: false, status: 500, body: "plain text" });
    const failed = await sendAnswer(fetchFn, "itm_ans", "Red");
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toContain("500");
    const dead = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const unreachable = await sendAnswer(dead, "itm_ans", "Red");
    expect(unreachable).toEqual({
      ok: false,
      error: "The board server is not reachable. The answer was not sent.",
    });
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

function httpRequest(
  port: number,
  method: string,
  path: string,
  body: string | undefined,
  host: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = { host, ...extraHeaders };
  if (body && !("content-type" in headers)) headers["content-type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const postAnswer = (
  board: Board,
  uid: string,
  payload: unknown,
  opts: { host?: string; origin?: string; contentType?: string } = {},
) =>
  httpRequest(
    board.port,
    "POST",
    `/api/items/${uid}/answers`,
    JSON.stringify(payload),
    opts.host ?? `127.0.0.1:${board.port}`,
    {
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(opts.contentType ? { "content-type": opts.contentType } : {}),
    },
  );

const colourQuestion = {
  eventId: "e1",
  text: "Which colour?",
  gist: "Colour pick",
  decisions: [
    {
      question: "Which colour?",
      replies: [
        { label: "Red", recommended: false },
        { label: "Blue", recommended: false },
      ],
    },
  ],
};

const fakeItem = (over: Record<string, unknown>) => ({
  uid: "itm_ans",
  number: 12,
  owner: { name: "atlas" },
  title: "Pick a colour",
  status: "needs_you",
  links: [],
  lastActivityAt: 1_700_000_000_000,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  closedAt: null,
  question: colourQuestion,
  ...over,
});

/** A fake `orca` that records its arguments and refuses an answer without the owner session. */
async function writeFakeOrca(
  dir: string,
  opts: { setExit?: number; setStderr?: string; wakeExit?: number; wakeStderr?: string } = {},
): Promise<{ cli: string; argsFile: string }> {
  const argsFile = join(dir, "orca-args.txt");
  await writeFile(argsFile, "");
  const listReply = JSON.stringify({
    ok: true,
    result: {
      items: [
        fakeItem({}),
        fakeItem({
          uid: "itm_prog",
          number: 13,
          title: "Under way",
          status: "in_progress",
          question: null,
        }),
        fakeItem({ uid: "itm_noq", number: 14, title: "No question", question: null }),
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
      '  *"orchestration send "*)',
      ...(opts.wakeStderr ? [`    printf '%s\\n' '${opts.wakeStderr}' >&2`] : []),
      ...(opts.wakeExit ? [`    exit ${opts.wakeExit}`] : []),
      `    printf '%s\\n' '{"ok":true,"result":{"messageId":"msg_1"}}'`,
      "    ;;",
      '  *" item set "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "atlas-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      ...(opts.setStderr ? [`    printf '%s\\n' '${opts.setStderr}' >&2`] : []),
      ...(opts.setExit ? [`    exit ${opts.setExit}`] : []),
      `    printf '%s\\n' '{"ok":true,"result":{"item":{"uid":"itm_ans","status":"in_progress"}}}'`,
      "    ;;",
      '  *"bot chats"*)',
      `    printf '%s\\n' '{"ok":true,"result":{"chats":[{"id":"atlas-home-session","home":true,"homeOf":"owner","closed":false}]}}'`,
      "    ;;",
      '  *"bot list"*)',
      `    printf '%s\\n' '{"ok":true,"result":{"bots":[{"name":"atlas"}]}}'`,
      "    ;;",
      "  *)",
      `    printf '%s\\n' '${listReply}'`,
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

const setBlocks = (text: string) => argBlocks(text).filter((b) => b.includes("set"));

describe("POST /api/items/:uid/answers with a stubbed orca executable", () => {
  test("records an option answer through the owner's home chat session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: cli });
      const answered = await postAnswer(board, "itm_ans", { answer: "Red" });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.body)).toEqual({ ok: true });
      const blocks = setBlocks(await readFile(argsFile, "utf8"));
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toEqual([
        "bot",
        "item",
        "set",
        "--id",
        "itm_ans",
        "--comment",
        "Red",
        "--status",
        "in-progress",
        "--json",
      ]);
      // The write needed the chats lookup first, for the same bot.
      const all = argBlocks(await readFile(argsFile, "utf8"));
      expect(all.some((b) => b.join(" ") === "bot chats --bot atlas --json")).toBe(true);

      // The wake mail went to the owning bot about its item, with no caller session.
      const wakes = argBlocks(await readFile(argsFile, "utf8")).filter(
        (b) => b[0] === "orchestration",
      );
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toEqual([
        "orchestration",
        "send",
        "--to",
        "bot:atlas",
        "--item",
        "12",
        "--type",
        "handoff",
        "--subject",
        "Answer recorded on item #12",
        "--body",
        'The pending question on item #12 was answered from the board: "Red". The item is back In progress with the answer recorded as a comment.',
        "--json",
      ]);

      const free = await postAnswer(board, "itm_ans", { answer: "  Neither, thanks  " });
      expect(free.status).toBe(200);
      const after = setBlocks(await readFile(argsFile, "utf8"));
      expect(after).toHaveLength(2);
      expect(after[1]).toContain("Neither, thanks");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("guards reject foreign origins, non-JSON bodies and foreign hosts before any write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: cli });
      const foreign = await postAnswer(
        board,
        "itm_ans",
        { answer: "Red" },
        {
          origin: "https://evil.example",
        },
      );
      expect(foreign.status).toBe(403);
      const plain = await postAnswer(
        board,
        "itm_ans",
        { answer: "Red" },
        {
          contentType: "text/plain",
        },
      );
      expect(plain.status).toBe(415);
      const evilHost = await postAnswer(
        board,
        "itm_ans",
        { answer: "Red" },
        {
          host: `evil.example:${board.port}`,
        },
      );
      expect(evilHost.status).toBe(403);
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(0);

      const sameOrigin = await postAnswer(
        board,
        "itm_ans",
        { answer: "Red" },
        {
          origin: `http://127.0.0.1:${board.port}`,
        },
      );
      expect(sameOrigin.status).toBe(200);
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("validation refuses unknown, answered-under-way and question-less items without writing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: cli });
      expect((await postAnswer(board, "itm_missing", { answer: "Red" })).status).toBe(404);
      expect((await postAnswer(board, "itm_prog", { answer: "Red" })).status).toBe(409);
      expect((await postAnswer(board, "itm_noq", { answer: "Red" })).status).toBe(409);
      expect((await postAnswer(board, "itm_ans", { answer: "   " })).status).toBe(400);
      expect((await postAnswer(board, "itm_ans", { answer: 42 })).status).toBe(400);
      expect(
        (await postAnswer(board, "itm_ans", { answer: "x".repeat(MAX_ANSWER_LENGTH + 1) })).status,
      ).toBe(400);
      expect((await postAnswer(board, "--help", { answer: "Red" })).status).toBe(400);
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a CLI failure stays generic to the client and sanitized in the server log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir, {
        setExit: 1,
        setStderr: "boom atlas-home-session http://x.test/y Red",
      });
      const board = await startBoard({ ORCA_CLI: cli });
      const answered = await postAnswer(board, "itm_ans", { answer: "Red" });
      expect(answered.status).toBe(502);
      expect(JSON.parse(answered.body)).toEqual({
        ok: false,
        error: "Could not send the answer. Try again.",
      });
      for (const secret of ["atlas-home-session", "x.test", "boom"]) {
        expect(answered.body).not.toContain(secret);
      }
      const expected =
        "[orca-board] Could not record the answer (item answer, exit 1). boom [redacted] [url] [redacted]";
      const deadline = Date.now() + 5_000;
      while (!board.stderrText().includes(expected) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      const log = board.stderrText();
      expect(log).toContain(expected);
      const line = log.split("\n").find((l) => l.includes("Could not record the answer"));
      expect(line).toBe(expected);
      // A failed record never reaches the wake mail.
      const wakes = argBlocks(await readFile(argsFile, "utf8")).filter(
        (b) => b[0] === "orchestration",
      );
      expect(wakes).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed wake mail still counts as sent, with the failure only in the log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir, {
        wakeExit: 1,
        wakeStderr: "mail boom http://x.test/y Red",
      });
      const board = await startBoard({ ORCA_CLI: cli });
      const answered = await postAnswer(board, "itm_ans", { answer: "Red" });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.body)).toEqual({ ok: true });
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
      const expected =
        "[orca-board] Answer recorded but the wake mail was not sent (wake, exit 1). mail boom [url] [redacted]";
      const deadline = Date.now() + 5_000;
      while (!board.stderrText().includes(expected) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(board.stderrText()).toContain(expected);
      expect(answered.body).not.toContain("mail boom");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/items/:uid/answers in fixture mode", () => {
  test("records the sent state in memory only, with no CLI call", async () => {
    const board = await startBoard({
      ORCA_BOARD_FIXTURE: "fixtures/items.json",
      // A CLI that cannot run proves fixture mode never calls it.
      ORCA_CLI: "/nonexistent/orca",
    });
    const host = `127.0.0.1:${board.port}`;
    // Cache the details before answering, so a stale reply would show up here.
    const before = await httpRequest(board.port, "GET", "/api/items/itm_101", undefined, host);
    expect(JSON.parse(before.body).item.status).toBe("needs_you");

    const answered = await postAnswer(board, "itm_101", { answer: "Option A" });
    expect(answered.status).toBe(200);
    expect(JSON.parse(answered.body)).toEqual({ ok: true });

    const list = JSON.parse(
      (await httpRequest(board.port, "GET", "/api/items", undefined, host)).body,
    );
    const card = list.items.find((i: { id: string }) => i.id === "itm_101");
    expect(card.status).toBe("in_progress");
    expect(card.question).toBeNull();

    const detail = JSON.parse(
      (await httpRequest(board.port, "GET", "/api/items/itm_101", undefined, host)).body,
    );
    expect(detail.item.status).toBe("in_progress");
    expect(detail.item.question).toBeNull();

    // Answered once, the item is no longer waiting for an answer.
    expect((await postAnswer(board, "itm_101", { answer: "Option B" })).status).toBe(409);
    expect((await postAnswer(board, "itm_102", { answer: "x" })).status).toBe(409);
    expect((await postAnswer(board, "itm_999", { answer: "x" })).status).toBe(404);
    expect((await postAnswer(board, "itm_201", { answer: " " })).status).toBe(400);
  });
});
