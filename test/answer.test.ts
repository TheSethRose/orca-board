import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import detailFixture from "../fixtures/item-detail.json";
import {
  AnswerFailedError,
  AnswerWakeError,
  answerItem,
  parseAnswerInput,
  recordAnswer,
  wakeItemOwner,
} from "../src/answer";
import { MAX_ANSWER_LENGTH, normalizeItem, parsePendingQuestions } from "../src/board";
import {
  answerViewFor,
  sendAnswer,
  sentFeedbackFor,
  setAnswerFeedback,
} from "../src/client/answer";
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

describe("parsePendingQuestions", () => {
  test("reads the id, prompt and option labels from the real list/detail shape", () => {
    expect(parsePendingQuestions(realQuestion)).toEqual([
      {
        id: "e275",
        prompt: "Which test option should the board submit?",
        context: "Throwaway item for testing answers on board cards.",
        options: [
          { label: "First test option", detail: null, recommended: false },
          { label: "Second test option", detail: null, recommended: false },
        ],
        multiple: false,
      },
    ]);
  });

  test("reads non-question values as no questions", () => {
    for (const raw of [null, undefined, "nope", 42, [], {}]) {
      expect(parsePendingQuestions(raw)).toEqual([]);
    }
  });

  test("a decision without a prompt is retained as a malformed entry", () => {
    expect(parsePendingQuestions({ decisions: [{ replies: [{ label: "A" }] }] })).toEqual([
      {
        id: null,
        prompt: "",
        context: null,
        options: [{ label: "A", detail: null, recommended: false }],
        multiple: false,
        malformed: true,
      },
    ]);
    expect(parsePendingQuestions({ decisions: [] })).toEqual([]);
    expect(parsePendingQuestions({ decisions: "nope" })).toEqual([
      { id: null, prompt: "", context: null, options: [], multiple: false, malformed: true },
    ]);
  });

  test("every reply in one decision stays, in order, duplicates included", () => {
    expect(
      parsePendingQuestions({
        decisions: [
          {
            question: "Pick one?",
            replies: ["Alpha", { label: "Beta" }, { label: "Alpha" }, { nope: 1 }, " "],
          },
        ],
      }),
    ).toEqual([
      {
        id: null,
        prompt: "Pick one?",
        context: null,
        options: [
          { label: "Alpha", detail: null, recommended: false },
          { label: "Beta", detail: null, recommended: false },
          { label: "Alpha", detail: null, recommended: false },
        ],
        multiple: false,
      },
    ]);
  });

  test("a label repeated by a later decision stays in its own question", () => {
    expect(
      parsePendingQuestions({
        decisions: [
          { question: "First?", replies: [{ label: "Yes" }, { label: "No" }] },
          { question: "Second?", replies: [{ label: "Yes" }, { label: "Maybe" }] },
        ],
      }),
    ).toEqual([
      {
        id: null,
        prompt: "First?",
        context: null,
        options: [
          { label: "Yes", detail: null, recommended: false },
          { label: "No", detail: null, recommended: false },
        ],
        multiple: false,
      },
      {
        id: null,
        prompt: "Second?",
        context: null,
        options: [
          { label: "Yes", detail: null, recommended: false },
          { label: "Maybe", detail: null, recommended: false },
        ],
        multiple: false,
      },
    ]);
  });

  test("eleven options all parse through, with no cap", () => {
    const replies = Array.from({ length: 11 }, (_, i) => ({ label: `Opt ${i}` }));
    const parsed = parsePendingQuestions({ decisions: [{ question: "Pick?", replies }] });
    expect(parsed[0]?.options.map((option) => option.label)).toEqual(
      Array.from({ length: 11 }, (_, i) => `Opt ${i}`),
    );
  });

  test("a question with no replies keeps its prompt and no options", () => {
    expect(parsePendingQuestions({ decisions: [{ question: "Why?" }] })).toEqual([
      { id: null, prompt: "Why?", context: null, options: [], multiple: false },
    ]);
  });
});

describe("question fields on items and details", () => {
  test("normalizeItem carries the pending question and its id from list replies", () => {
    const item = normalizeItem({
      uid: "itm_q",
      number: 3,
      title: "Needs a pick",
      status: "needs_you",
      owner: { name: "atlas" },
      links: [],
      question: realQuestion,
    });
    expect(item?.questions).toEqual([
      {
        id: "e275",
        prompt: "Which test option should the board submit?",
        context: "Throwaway item for testing answers on board cards.",
        options: [
          { label: "First test option", detail: null, recommended: false },
          { label: "Second test option", detail: null, recommended: false },
        ],
        multiple: false,
      },
    ]);
    const bare = normalizeItem({ uid: "itm_b", status: "planned", question: null });
    expect(bare?.questions).toEqual([]);
  });

  test("parseItemDetail carries the pending question and its id from detail replies", () => {
    const item = parseItemDetail(JSON.stringify(detailFixture.itm_101));
    expect(item.questions).toEqual([
      {
        id: "e5",
        prompt: "Which headline?",
        context: "Headline choice",
        options: [
          { label: "Option A", detail: null, recommended: false },
          { label: "Option B", detail: null, recommended: false },
        ],
        multiple: false,
      },
    ]);
  });
});

describe("parseAnswerInput", () => {
  test("trims the answer and carries the question id", () => {
    expect(parseAnswerInput({ answer: "  First test option  ", questionId: " e275 " })).toEqual({
      answer: "First test option",
      questionId: "e275",
    });
    expect(parseAnswerInput({ answer: "Red" })).toEqual({ answer: "Red", questionId: null });
    expect(parseAnswerInput({ answer: "Red", questionId: null })).toEqual({
      answer: "Red",
      questionId: null,
    });
  });

  test.each([{}, { answer: "" }, { answer: "   " }, { answer: 42 }, null, "nope"])(
    "rejects %p",
    (value) => {
      expect(() => parseAnswerInput(value)).toThrow();
    },
  );

  test("rejects a non-text or overlong question id", () => {
    expect(() => parseAnswerInput({ answer: "Red", questionId: 42 })).toThrow(/question id/);
    expect(() => parseAnswerInput({ answer: "Red", questionId: "x".repeat(129) })).toThrow(
      /question id/,
    );
  });

  test("an answer at the cap passes and one over it does not", () => {
    expect(parseAnswerInput({ answer: "x".repeat(MAX_ANSWER_LENGTH) }).answer).toHaveLength(
      MAX_ANSWER_LENGTH,
    );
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
  recordThrows?: unknown;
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
    if (reply.recordThrows) throw reply.recordThrows;
    return { stdout: reply.stdout, stderr: reply.stderr ?? "", code: reply.code ?? 0 };
  };
  return { run, calls, envs };
}

describe("answerItem", () => {
  const target = {
    uid: "itm_ans",
    owner: "atlas",
    number: 12,
    answer: "First test option",
    expectedVersion: 3,
  };

  test("looks up the owner home chat, records inline as that chat, then mails the bot", async () => {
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
        "--comment=First test option",
        "--status",
        "in-progress",
        "--expected-version",
        "3",
        "--json",
      ],
      [
        "orchestration",
        "send",
        "--to",
        "bot:atlas",
        "--chat",
        "new",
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

  test("exit 0 with unreadable output still counts as committed and still wakes", async () => {
    const { run, calls } = fakeRunner({ stdout: "recorded, no json here" });
    await expect(answerItem(run, target)).resolves.toBeNull();
    expect(calls).toHaveLength(3);
    expect(calls[2]?.[0]).toBe("orchestration");
  });

  test("a dash-leading answer travels inline as one --comment= value", async () => {
    const { run, calls } = fakeRunner({ stdout: JSON.stringify({ ok: true, result: {} }) });
    await answerItem(run, { ...target, answer: "--flag-like answer" });
    expect(calls[1]).toContain("--comment=--flag-like answer");
    expect(calls[1]).not.toContain("--flag-like answer");
  });

  test("an ok:false reply at exit 0 is a definite failure with fixed codes only", async () => {
    const { run } = fakeRunner({
      stdout: JSON.stringify({ ok: false, error: { message: "nope First test option" } }),
    });
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerFailedError);
    expect((error as AnswerFailedError).stage).toBe("record");
    expect((error as AnswerFailedError).code).toBe("bad_reply");
    expect((error as AnswerFailedError).exitCode).toBe(0);
    expect((error as AnswerFailedError).message).not.toContain("First test option");
  });

  test("a failed exit carries stage, fixed code and exit code, and no CLI text", async () => {
    const { run } = fakeRunner({
      stdout: "",
      code: 1,
      stderr: 'boom "First test option" atlas-home-session http://x.test/y',
    });
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerFailedError);
    expect((error as AnswerFailedError).stage).toBe("record");
    expect((error as AnswerFailedError).code).toBe("exit");
    expect((error as AnswerFailedError).exitCode).toBe(1);
    expect((error as Error).message).not.toContain("boom");
  });

  test("a timed-out record carries the timeout code at the record stage", async () => {
    const { run, calls } = fakeRunner({
      stdout: "",
      recordThrows: new CliError("The Orca CLI did not answer within 20s.", "timeout"),
    });
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerFailedError);
    expect((error as AnswerFailedError).stage).toBe("record");
    expect((error as AnswerFailedError).code).toBe("timeout");
    // No wake attempt follows an uncertain record inside this call.
    expect(calls).toHaveLength(2);
  });

  test("a timed-out record carries only its own proven comment event id", async () => {
    const cases: { stdout: string; want: string | null }[] = [
      {
        // Successful reply with this call's explicit comment event field.
        stdout: JSON.stringify({
          ok: true,
          result: { item: { uid: "itm_ans" }, commentEventId: "e2" },
        }),
        want: "e2",
      },
      {
        // Unsuccessful envelope: commented events inside it prove nothing.
        stdout: JSON.stringify({
          ok: false,
          error: { message: "nope" },
          result: { events: [{ id: "e2", kind: "commented" }] },
        }),
        want: null,
      },
      {
        // Successful reply carrying only a history dump: the last generic
        // commented event is not this write's proven comment.
        stdout: JSON.stringify({
          ok: true,
          result: {
            item: { uid: "itm_ans" },
            events: [
              { id: "e1", kind: "commented" },
              { id: "e2", kind: "commented" },
            ],
          },
        }),
        want: null,
      },
      { stdout: '{"ok":true,"result":{"commentEventId":"e', want: null },
      { stdout: "not json at all", want: null },
    ];
    for (const { stdout, want } of cases) {
      const { run } = fakeRunner({
        stdout: "",
        recordThrows: new CliError("The Orca CLI did not answer within 20s.", "timeout", stdout),
      });
      const error = await recordAnswer(run, target).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AnswerFailedError);
      expect((error as AnswerFailedError).code).toBe("timeout");
      expect((error as AnswerFailedError).commentEventId).toBe(want);
    }
  });

  test("a spawn failure maps to the spawn code at its stage", async () => {
    const run: Runner = async () => {
      throw new CliError("Could not start the Orca CLI (`/secret/path/orca`).", "ENOENT");
    };
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerFailedError);
    expect((error as AnswerFailedError).stage).toBe("lookup");
    expect((error as AnswerFailedError).code).toBe("spawn");
    expect((error as Error).message).not.toContain("/secret/path");
  });

  test("when the chats lookup fails, no item set is attempted", async () => {
    const calls: string[][] = [];
    const run: Runner = async (args) => {
      calls.push(args);
      return { stdout: "", stderr: "chats boom", code: 2 };
    };
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerFailedError);
    expect((error as AnswerFailedError).stage).toBe("lookup");
    expect((error as AnswerFailedError).code).toBe("exit");
    expect((error as AnswerFailedError).exitCode).toBe(2);
    expect(calls).toEqual([["bot", "chats", "--bot", "atlas", "--json"]]);
  });

  test("a failed wake mail throws AnswerWakeError with fixed codes, answer recorded", async () => {
    const { run, calls } = fakeRunner({
      stdout: JSON.stringify({ ok: true, result: { item: { uid: "itm_ans" } } }),
      wakeExit: 1,
      wakeStderr: "mail boom http://x.test/y First test option",
    });
    const error = await answerItem(run, target).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerWakeError);
    expect((error as AnswerWakeError).stage).toBe("wake");
    expect((error as AnswerWakeError).code).toBe("exit");
    expect((error as AnswerWakeError).exitCode).toBe(1);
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
    expect((error as AnswerWakeError).code).toBe("bad_reply");
  });

  test("recordAnswer returns the recorded comment's event id from the write reply", async () => {
    const { run, calls } = fakeRunner({
      stdout: JSON.stringify({
        ok: true,
        result: {
          item: { uid: "itm_ans" },
          commentEventId: "e2",
          events: [
            { id: "e1", kind: "commented" },
            { id: "e2", kind: "commented" },
          ],
        },
      }),
    });
    await expect(recordAnswer(run, target)).resolves.toBe("e2");
    // The record step alone sends no wake mail.
    expect(calls).toHaveLength(2);
  });

  test("free text goes through the same inline record call as an option label", async () => {
    const { run, calls } = fakeRunner({ stdout: JSON.stringify({ ok: true, result: {} }) });
    await answerItem(run, { ...target, answer: "My own words here" });
    expect(calls[1]).toContain("--comment=My own words here");
  });
});

describe("wakeItemOwner with a finished prior chat", () => {
  // Mirrors Orca 1.4.320: a send aimed at the item's finished chat (`--item`) is
  // refused with nothing sent, while `--chat new` starts a new chat on the bot
  // and delivers. The stub records only delivered wakes.
  function finishedChatRunner(delivered: string[][], opts: { failAll?: boolean } = {}) {
    const sends: string[][] = [];
    const run: Runner = async (args) => {
      if (args[0] !== "orchestration") {
        return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: "", code: 0 };
      }
      sends.push(args);
      const startsNewChat = args.includes("--chat") && args[args.indexOf("--chat") + 1] === "new";
      if (opts.failAll || !startsNewChat) {
        return {
          stdout: JSON.stringify({
            ok: false,
            error: { code: "runtime_error", message: "Nothing was sent." },
          }),
          stderr: "error: runtime_error: Nothing was sent.",
          code: 1,
        };
      }
      delivered.push(args);
      return {
        stdout: JSON.stringify({ ok: true, result: { messageId: "msg_1" } }),
        stderr: "",
        code: 0,
      };
    };
    return { run, sends };
  }

  test("wakes a bot named with a space whose prior chat finished, in exactly one send", async () => {
    const delivered: string[][] = [];
    const { run, sends } = finishedChatRunner(delivered);
    await expect(
      wakeItemOwner(run, { owner: "Social Media", number: 153, answer: "Skip for now" }),
    ).resolves.toBeUndefined();
    expect(sends).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("bot:Social Media");
    expect(delivered[0]).toContain("--chat");
    expect(delivered[0]).toContain("new");
    expect(delivered[0]).not.toContain("--item");
    expect(delivered[0]).toContain("handoff");
  });

  test("a failed wake still throws AnswerWakeError instead of reporting success", async () => {
    const delivered: string[][] = [];
    const { run, sends } = finishedChatRunner(delivered, { failAll: true });
    const error = await wakeItemOwner(run, {
      owner: "Social Media",
      number: 153,
      answer: "Skip for now",
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AnswerWakeError);
    expect((error as AnswerWakeError).stage).toBe("wake");
    expect(sends).toHaveLength(1);
    expect(delivered).toHaveLength(0);
  });
});

describe("sendAnswer", () => {
  let seq = 0;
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

  test("posts the answer and question id as JSON to the item's answers path", async () => {
    const { fetchFn, seen } = stubFetch({
      ok: true,
      status: 200,
      body: { ok: true, state: "answered" },
    });
    await expect(sendAnswer(fetchFn, "itm_lock_a", "Red", "e1")).resolves.toEqual({
      ok: true,
      state: "answered",
    });
    expect(seen[0]?.url).toBe("/api/items/itm_lock_a/answers");
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ answer: "Red", questionId: "e1" });
  });

  test("a matching concurrent submit joins the single in-flight POST", async () => {
    seq++;
    const uid = `itm_lock_${seq}`;
    let release: ((v: Response) => void) | undefined;
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    }) as unknown as typeof fetch;
    const first = sendAnswer(fetchFn, uid, "Red", "e1");
    const second = sendAnswer(fetchFn, uid, "  Red  ", "e1");
    expect(calls).toBe(1);
    release?.({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, state: "recorded_not_woken", receipt: "r-1" }),
    } as Response);
    await expect(first).resolves.toEqual({ ok: true, state: "recorded_not_woken", receipt: "r-1" });
    await expect(second).resolves.toEqual({
      ok: true,
      state: "recorded_not_woken",
      receipt: "r-1",
    });
    // After settling, the lock is free: a retry posts again.
    const third = sendAnswer(fetchFn, uid, "Red", "e1");
    expect(calls).toBe(2);
    release?.({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, state: "answered" }),
    } as Response);
    await expect(third).resolves.toEqual({ ok: true, state: "answered" });
  });

  test("a different-text submit while one is in flight gets busy, never the first success", async () => {
    seq++;
    const uid = `itm_lock_${seq}`;
    let release: ((v: Response) => void) | undefined;
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    }) as unknown as typeof fetch;
    const first = sendAnswer(fetchFn, uid, "Red", "e1");
    const busy = await sendAnswer(fetchFn, uid, "Blue", "e1");
    expect(busy).toEqual({
      ok: false,
      error: "Wait for the answer to finish sending.",
      code: "busy",
    });
    expect(calls).toBe(1);
    release?.({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, state: "answered" }),
    } as Response);
    await expect(first).resolves.toEqual({ ok: true, state: "answered" });
  });

  test("the same text under a second question id is not joined to the first submission", async () => {
    seq++;
    const uid = `itm_lock_${seq}`;
    let release: ((v: Response) => void) | undefined;
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    }) as unknown as typeof fetch;
    const first = sendAnswer(fetchFn, uid, "Red", "e1");
    const busy = await sendAnswer(fetchFn, uid, "Red", "e2");
    expect(busy).toEqual({
      ok: false,
      error: "Wait for the answer to finish sending.",
      code: "busy",
    });
    expect(calls).toBe(1);
    release?.({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, state: "answered" }),
    } as Response);
    await expect(first).resolves.toEqual({ ok: true, state: "answered" });
  });

  test("a crafted split at the old separator boundary does not join", async () => {
    seq++;
    const uid = `itm_lock_${seq}`;
    let release: ((v: Response) => void) | undefined;
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    }) as unknown as typeof fetch;
    // Old concatenated key would be "e1|a|b" for both of these.
    const first = sendAnswer(fetchFn, uid, "a|b", "e1");
    const busy = await sendAnswer(fetchFn, uid, "b", "e1|a");
    expect(busy).toEqual({
      ok: false,
      error: "Wait for the answer to finish sending.",
      code: "busy",
    });
    expect(calls).toBe(1);
    release?.({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, state: "answered" }),
    } as Response);
    await expect(first).resolves.toEqual({ ok: true, state: "answered" });
  });

  test("different items do not block each other", async () => {
    seq++;
    const { fetchFn, seen } = stubFetch({
      ok: true,
      status: 200,
      body: { ok: true, state: "answered" },
    });
    await Promise.all([
      sendAnswer(fetchFn, `itm_lock_${seq}_a`, "Red", "e1"),
      sendAnswer(fetchFn, `itm_lock_${seq}_b`, "Blue", "e1"),
    ]);
    expect(seen).toHaveLength(2);
  });

  test("a refusal comes back as its plain error, uncertain included", async () => {
    const { fetchFn } = stubFetch({
      ok: false,
      status: 409,
      body: { ok: false, error: "That item is not waiting for an answer." },
    });
    await expect(sendAnswer(fetchFn, "itm_lock_b", "Red", "e1")).resolves.toEqual({
      ok: false,
      error: "That item is not waiting for an answer.",
    });
    const { fetchFn: uncertain } = stubFetch({
      ok: false,
      status: 502,
      body: { ok: false, error: "may have been recorded", code: "uncertain" },
    });
    await expect(sendAnswer(uncertain, "itm_lock_c", "Red", "e1")).resolves.toEqual({
      ok: false,
      error: "may have been recorded",
      code: "uncertain",
    });
  });

  test("a non-JSON reply and a dead server both read as not sent", async () => {
    const { fetchFn } = stubFetch({ ok: false, status: 500, body: "plain text" });
    const failed = await sendAnswer(fetchFn, "itm_lock_d", "Red", "e1");
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toContain("500");
    const dead = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(sendAnswer(dead, "itm_lock_e", "Red", "e1")).resolves.toEqual({
      ok: false,
      error: "The board server is not reachable. The answer was not sent.",
      code: "unreachable",
    });
  });
});

describe("answerViewFor feedback decisions", () => {
  const question = (id: string) => ({
    id,
    prompt: "Which colour?",
    context: null,
    options: [
      { label: "Red", detail: null, recommended: false },
      { label: "Blue", detail: null, recommended: false },
    ],
    multiple: false,
  });

  test("uncertain feedback renders with no pending question (timeout committed)", () => {
    setAnswerFeedback("itm_view_a", {
      kind: "uncertain",
      answer: "Blue",
      questionId: "e1",
      error: "This answer may already have been recorded. Check the board before trying again.",
    });
    const view = answerViewFor("itm_view_a", []);
    expect(view.kind).toBe("uncertain");
    if (view.kind === "uncertain") {
      expect(view.feedback.answer).toBe("Blue");
      expect(view.feedback.error).toContain("may already have been recorded");
    }
  });

  test("sent feedback wins over a stale read of the same question", () => {
    setAnswerFeedback("itm_view_b", { kind: "sent", questionId: "e1" });
    expect(answerViewFor("itm_view_b", [question("e1")]).kind).toBe("sent");
  });

  test("a new question id supersedes old sent feedback with controls", () => {
    setAnswerFeedback("itm_view_c", { kind: "sent", questionId: "e1" });
    const view = answerViewFor("itm_view_c", [question("e2")]);
    expect(view).toEqual({ kind: "controls", draft: null, error: null });
  });

  test("uncertain draft reappears in controls for the same question only", () => {
    setAnswerFeedback("itm_view_d", {
      kind: "uncertain",
      answer: "Blue",
      questionId: "e1",
      error: "may have been recorded",
    });
    expect(answerViewFor("itm_view_d", [question("e1")])).toEqual({
      kind: "controls",
      draft: "Blue",
      error: "may have been recorded",
    });
    expect(answerViewFor("itm_view_d", [question("e2")])).toEqual({
      kind: "controls",
      draft: null,
      error: null,
    });
    expect(answerViewFor("itm_view_d", []).kind).toBe("uncertain");
  });

  test("wake-retry success stores sent under the original question, not a later one", () => {
    // The wake-retry success path stores sentFeedbackFor(feedback.questionId).
    setAnswerFeedback("itm_view_e", sentFeedbackFor("e1"));
    expect(answerViewFor("itm_view_e", []).kind).toBe("sent");
    expect(answerViewFor("itm_view_e", [question("e1")]).kind).toBe("sent");
    expect(answerViewFor("itm_view_e", [question("e2")])).toEqual({
      kind: "controls",
      draft: null,
      error: null,
    });
  });

  test("no feedback with no question renders nothing; with a question, controls", () => {
    expect(answerViewFor("itm_view_none", []).kind).toBe("none");
    expect(answerViewFor("itm_view_none", [question("e1")]).kind).toBe("controls");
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

const postWake = (
  board: Board,
  uid: string,
  receipt: unknown,
  opts: { host?: string; origin?: string; contentType?: string } = {},
) =>
  httpRequest(
    board.port,
    "POST",
    `/api/items/${uid}/answers/wake`,
    JSON.stringify({ receipt }),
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
  version: 7,
  question: colourQuestion,
  ...over,
});

/** A pending question with no event id: binding must refuse it. */
const noIdQuestion = {
  text: "Which colour?",
  gist: "Colour pick",
  decisions: [
    {
      question: "Which colour?",
      replies: [{ label: "Red", recommended: false }],
    },
  ],
};

/** Two questions sharing an option label: complex, never board-answerable. */
const twoQuestions = {
  eventId: "e1",
  text: "Two picks?",
  gist: "Two picks",
  decisions: [
    {
      question: "Which colour?",
      replies: [
        { label: "Red", recommended: true },
        { label: "Blue", recommended: false },
      ],
    },
    {
      question: "Which finish?",
      replies: [
        { label: "Red", recommended: false },
        { label: "Matte", recommended: false },
      ],
    },
  ],
};

/** Two decisions, the second with no prompt: malformed, poisons the whole ask. */
const malformedTwoQuestions = {
  eventId: "e1",
  text: "Two picks?",
  gist: "Two picks",
  decisions: [
    {
      question: "Which colour?",
      replies: [
        { label: "Red", recommended: false },
        { label: "Blue", recommended: false },
      ],
    },
    {
      replies: [{ label: "Red", recommended: false }],
    },
  ],
};

/** One decision whose replies field is not a list: malformed on its own. */
const malformedSingleQuestion = {
  eventId: "e1",
  text: "Which colour?",
  gist: "Colour pick",
  decisions: [
    {
      question: "Which colour?",
      replies: "Red or blue",
    },
  ],
};

/** Valid text but a present non-array decisions field: malformed whole ask. */
const badDecisionsQuestion = {
  eventId: "e1",
  text: "Who should own the support rota this week?",
  gist: "Support rota owner",
  decisions: "owner is named in the text",
};

/** One pick-several question: complex, never board-answerable. */
const multiQuestion = {
  eventId: "e1",
  text: "Which colours?",
  gist: "Colour picks",
  decisions: [
    {
      question: "Which colours?",
      multi: true,
      replies: [
        { label: "Red", recommended: false },
        { label: "Blue", recommended: false },
      ],
    },
  ],
};

const fakeDetail = (item: Record<string, unknown>, events: unknown[] = []) =>
  JSON.stringify({ ok: true, result: { item, events } });

/** A fake `orca` that records its arguments and refuses an answer without the owner session. */
async function writeFakeOrca(
  dir: string,
  opts: { setExit?: number; setStderr?: string; wakeFailTimes?: number; wakeStderr?: string } = {},
): Promise<{ cli: string; argsFile: string }> {
  const argsFile = join(dir, "orca-args.txt");
  const wakeCount = join(dir, "wake-count.txt");
  await writeFile(argsFile, "");
  await writeFile(wakeCount, "0");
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
        fakeItem({ uid: "itm_noid", number: 15, title: "No question id", question: noIdQuestion }),
        fakeItem({ uid: "itm_twoq", number: 16, title: "Two questions", question: twoQuestions }),
        fakeItem({
          uid: "itm_multisel",
          number: 17,
          title: "Pick several",
          question: multiQuestion,
        }),
        fakeItem({
          uid: "itm_bad2",
          number: 18,
          title: "Malformed second question",
          question: malformedTwoQuestions,
        }),
        fakeItem({
          uid: "itm_bad1",
          number: 19,
          title: "Malformed replies",
          question: malformedSingleQuestion,
        }),
        fakeItem({
          uid: "itm_baddec",
          number: 20,
          title: "Non-array decisions",
          question: badDecisionsQuestion,
        }),
      ],
    },
  });
  const details: Record<string, string> = {
    itm_ans: fakeDetail(fakeItem({})),
    itm_prog: fakeDetail(
      fakeItem({ uid: "itm_prog", number: 13, status: "in_progress", question: null }),
    ),
    itm_noq: fakeDetail(fakeItem({ uid: "itm_noq", number: 14, question: null })),
    itm_noid: fakeDetail(fakeItem({ uid: "itm_noid", number: 15, question: noIdQuestion })),
    itm_twoq: fakeDetail(fakeItem({ uid: "itm_twoq", number: 16, question: twoQuestions })),
    itm_multisel: fakeDetail(
      fakeItem({ uid: "itm_multisel", number: 17, question: multiQuestion }),
    ),
    itm_bad2: fakeDetail(
      fakeItem({ uid: "itm_bad2", number: 18, question: malformedTwoQuestions }),
    ),
    itm_bad1: fakeDetail(
      fakeItem({ uid: "itm_bad1", number: 19, question: malformedSingleQuestion }),
    ),
    itm_baddec: fakeDetail(
      fakeItem({ uid: "itm_baddec", number: 20, question: badDecisionsQuestion }),
      [
        {
          id: "e1",
          kind: "commented",
          actor: { kind: "bot", botId: "bot_atlas" },
          data: { text: "Who should own the support rota this week?" },
          at: 1_700_000_000_000,
        },
      ],
    ),
  };
  const cli = join(dir, "fake-orca");
  await writeFile(
    cli,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> '${argsFile}'`,
      `printf '%s\\n' '---' >> '${argsFile}'`,
      'case " $* " in',
      '  *"orchestration send "*)',
      `    n=$(cat '${wakeCount}' 2>/dev/null || echo 0)`,
      "    n=$((n + 1))",
      `    printf '%s' "$n" > '${wakeCount}'`,
      `    if [ "$n" -le ${opts.wakeFailTimes ?? 0} ]; then printf '%s\\n' '${opts.wakeStderr ?? "wake boom"}' >&2; exit 1; fi`,
      `    printf '%s\\n' '{"ok":true,"result":{"messageId":"msg_1"}}'`,
      "    ;;",
      '  *" item set "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "atlas-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      ...(opts.setStderr ? [`    printf '%s\\n' '${opts.setStderr}' >&2`] : []),
      ...(opts.setExit ? [`    exit ${opts.setExit}`] : []),
      `    printf '%s\\n' '{"ok":true,"result":{"item":{"uid":"itm_ans","status":"in_progress"}}}'`,
      "    ;;",
      '  *" item show "*)',
      `    case " $* " in`,
      ...Object.entries(details).map(
        ([uid, reply]) => `      *"${uid}"*) printf '%s\\n' '${reply}' ;;`,
      ),
      `      *) printf '%s\\n' '{"ok":false,"error":{"code":"not_found","message":"No such item."}}' ;;`,
      "    esac",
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

/**
 * A stateful fake `orca` for one atlas item (`itm_ans`, question `e1`): the record
 * call flips it to In progress with the answer in its history, so retries and stale
 * reads behave like the real CLI. Options slow the first show or the record call,
 * and fail the first wake deliveries.
 */
async function writeStatefulOrca(
  dir: string,
  opts: {
    setSleepSec?: number;
    setSleepBeforeMarkerSec?: number;
    setReturnsEvents?: boolean;
    setPrintsBeforeSleep?: boolean;
    repending?: boolean;
    wakeFailures?: number;
    wakeSleepSec?: number;
    slowFirstShowSec?: number;
    staleVersionReject?: boolean;
    commitVersion?: number;
    historyMode?:
      | "lookalike-before"
      | "lookalike-other"
      | "specific"
      | "older-borrow"
      | "ask-removed";
  } = {},
): Promise<{ cli: string; argsFile: string; startedFile: string }> {
  const argsFile = join(dir, "orca-args.txt");
  const answeredFile = join(dir, "answered.txt");
  const racedFile = join(dir, "raced.txt");
  const answerFile = join(dir, "answer.txt");
  const showCount = join(dir, "show-count.txt");
  const wakeCount = join(dir, "wake-count.txt");
  const startedFile = join(dir, "show-started.txt");
  await writeFile(argsFile, "");
  await writeFile(showCount, "0");
  await writeFile(wakeCount, "0");
  const item = (status: string, question: unknown, version: number) =>
    fakeItem({ status, question, version });
  const pendingItem = JSON.stringify(item("needs_you", colourQuestion, 3));
  // A committed record write lands at version 3 + 2 = 5 (comment event, then the
  // move out of Needs you), unless commitVersion overrides the done version.
  const doneItem = JSON.stringify(item("in_progress", null, opts.commitVersion ?? 5));
  const racedQuestion = { ...colourQuestion, eventId: "e2" };
  const racedItem = JSON.stringify(item("needs_you", racedQuestion, 4));
  const askEvent = {
    id: "e1",
    kind: "commented",
    actor: { kind: "bot", botId: "bot_atlas" },
    data: {
      text: "Which colour?",
      ask: {
        context: "Colour pick",
        questions: [
          {
            prompt: "Which colour?",
            options: [{ label: "Red" }, { label: "Blue" }],
          },
        ],
      },
    },
    at: 1_700_000_000_000,
  };
  const pendingDetail = fakeDetail(item("needs_you", colourQuestion, 3), [askEvent]);
  const racedDetail = fakeDetail(item("needs_you", racedQuestion, 4), [
    askEvent,
    {
      id: "e9",
      kind: "commented",
      actor: { kind: "bot", botId: "bot_atlas" },
      data: {
        text: "Which colour?",
        ask: {
          context: "Colour pick",
          questions: [{ prompt: "Which colour?", options: [{ label: "Red" }] }],
        },
      },
      at: 1_700_000_003_000,
    },
  ]);
  const commentEvent = (id: string, text: string, at: number) => ({
    id,
    kind: "commented",
    actor: { kind: "bot", botId: "bot_atlas" },
    data: { text },
    at,
  });
  const statusEvent = {
    id: "e3",
    kind: "status",
    actor: { kind: "bot", botId: "bot_atlas" },
    data: { from: "needs_you", to: "in_progress" },
    at: 1_700_000_002_000,
  };
  const lookalikeDetail =
    opts.historyMode === "lookalike-before"
      ? fakeDetail(item("in_progress", null, 5), [
          commentEvent("e0", "Red", 1_699_999_999_000),
          askEvent,
          statusEvent,
        ])
      : opts.historyMode === "lookalike-other"
        ? fakeDetail(item("in_progress", null, 5), [
            askEvent,
            commentEvent("e2", "Red", 1_700_000_001_000),
            commentEvent("e4", "Blue", 1_700_000_001_500),
            statusEvent,
          ])
        : opts.historyMode === "specific"
          ? fakeDetail(item("in_progress", null, 5), [
              askEvent,
              commentEvent("e2", "Red", 1_700_000_001_000),
              statusEvent,
            ])
          : null;
  // An older question (e1) already answered with the same text, then a newer
  // question (e9) pending: submitting for e9 must write normally, not borrow e1.
  const borrowedDetail =
    opts.historyMode === "older-borrow"
      ? fakeDetail(item("needs_you", { ...colourQuestion, eventId: "e9" }, 5), [
          askEvent,
          commentEvent("e2", "Red", 1_700_000_001_000),
          statusEvent,
          {
            id: "e9",
            kind: "commented",
            actor: { kind: "bot", botId: "bot_atlas" },
            data: {
              text: "Which colour?",
              ask: {
                context: "Colour pick",
                questions: [
                  { prompt: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] },
                ],
              },
            },
            at: 1_700_000_004_000,
          },
        ])
      : null;
  // After the first write and its failed wake, the same question is pending again
  // at version 5, so a resubmission starts a newer attempt under the same key.
  const rependingDetail = fakeDetail(item("needs_you", colourQuestion, 5), [askEvent]);
  // Done detail whose history no longer contains the ask event at all.
  const askRemovedDetail =
    opts.historyMode === "ask-removed"
      ? fakeDetail(item("in_progress", null, 5), [
          commentEvent("e2", "Red", 1_700_000_001_000),
          statusEvent,
        ])
      : null;
  const cli = join(dir, "fake-orca");
  await writeFile(
    cli,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> '${argsFile}'`,
      `printf '%s\\n' '---' >> '${argsFile}'`,
      'case " $* " in',
      '  *"orchestration send "*)',
      `    n=$(cat '${wakeCount}' 2>/dev/null || echo 0)`,
      "    n=$((n + 1))",
      `    printf '%s' "$n" > '${wakeCount}'`,
      `    if [ "$n" -le ${opts.wakeFailures ?? 0} ]; then printf '%s\\n' 'wake boom' >&2; exit 1; fi`,
      ...(opts.wakeSleepSec ? [`    sleep ${opts.wakeSleepSec}`] : []),
      `    printf '%s\\n' '{"ok":true,"result":{"messageId":"msg_1"}}'`,
      "    ;;",
      '  *" item set "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "atlas-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      ...(opts.staleVersionReject
        ? [
            `    touch '${racedFile}'`,
            `    printf '%s\\n' '{"ok":false,"error":{"code":"conflict","message":"version moved"}}' >&2`,
            "    exit 1",
          ]
        : []),
      ...(opts.setSleepBeforeMarkerSec ? [`    sleep ${opts.setSleepBeforeMarkerSec}`] : []),
      `    touch '${answeredFile}'`,
      `    for a in "$@"; do case "$a" in --comment=*) printf '%s' "\${a#--comment=}" > '${answerFile}' ;; esac; done`,
      ...(opts.setPrintsBeforeSleep
        ? [
            `    printf '%s\\n' '{"ok":true,"result":{"item":{"uid":"itm_ans","status":"in_progress"},"commentEventId":"e2","events":[{"id":"e1","kind":"commented"},{"id":"e2","kind":"commented"}]}}'`,
            `    sleep ${opts.setSleepSec ?? 3}`,
          ]
        : [
            ...(opts.setSleepSec ? [`    sleep ${opts.setSleepSec}`] : []),
            ...(opts.setReturnsEvents
              ? [
                  `    printf '%s\\n' '{"ok":true,"result":{"item":{"uid":"itm_ans","status":"in_progress"},"commentEventId":"e2","events":[{"id":"e1","kind":"commented"},{"id":"e2","kind":"commented"}]}}'`,
                ]
              : [
                  `    printf '%s\\n' '{"ok":true,"result":{"item":{"uid":"itm_ans","status":"in_progress"}}}'`,
                ]),
          ]),
      "    ;;",
      '  *" item show "*)',
      `    n=$(cat '${showCount}' 2>/dev/null || echo 0)`,
      "    n=$((n + 1))",
      `    printf '%s' "$n" > '${showCount}'`,
      ...(opts.slowFirstShowSec
        ? [`    if [ "$n" = "1" ]; then touch '${startedFile}'; sleep ${opts.slowFirstShowSec}; fi`]
        : []),
      ...(lookalikeDetail
        ? [`    printf '%s\\n' '${lookalikeDetail}'; exit 0 ;;`]
        : [
            `    if [ -f '${racedFile}' ]; then`,
            `      printf '%s\\n' '${racedDetail}'`,
            ...(opts.repending
              ? [
                  `    elif [ -f '${answeredFile}' ] && [ "$(cat '${wakeCount}' 2>/dev/null || echo 0)" -ge 1 ]; then`,
                  `      printf '%s\\n' '${rependingDetail}'`,
                ]
              : []),
            ...(askRemovedDetail
              ? [
                  `    elif [ -f '${answeredFile}' ]; then`,
                  `      printf '%s\\n' '${askRemovedDetail}'`,
                ]
              : [
                  `    elif [ -f '${answeredFile}' ]; then`,
                  `      ans=$(cat '${answerFile}' 2>/dev/null)`,
                  `      printf '{"ok":true,"result":{"item":%s,"events":[%s,{"id":"e2","kind":"commented","actor":{"kind":"bot","botId":"bot_atlas"},"data":{"text":"%s"},"at":1700000001000},{"id":"e3","kind":"status","actor":{"kind":"bot","botId":"bot_atlas"},"data":{"from":"needs_you","to":"in_progress"},"at":1700000002000}]}}' '${doneItem}' '${JSON.stringify(askEvent)}' "$ans"`,
                  "      printf '\\n'",
                ]),
            "    else",
            `      printf '%s\\n' '${borrowedDetail ?? pendingDetail}'`,
            "    fi",
            "    ;;",
          ]),
      '  *"bot chats"*)',
      `    printf '%s\\n' '{"ok":true,"result":{"chats":[{"id":"atlas-home-session","home":true,"homeOf":"owner","closed":false}]}}'`,
      "    ;;",
      '  *"bot list"*)',
      `    printf '%s\\n' '{"ok":true,"result":{"bots":[{"name":"atlas"}]}}'`,
      "    ;;",
      "  *)",
      `    if [ -f '${racedFile}' ]; then printf '%s\\n' '{"ok":true,"result":{"items":[${racedItem}]}}'; elif [ -f '${answeredFile}' ]; then printf '%s\\n' '{"ok":true,"result":{"items":[${doneItem}]}}'; else printf '%s\\n' '{"ok":true,"result":{"items":[${pendingItem}]}}'; fi`,
      "    ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(cli, 0o755);
  return { cli, argsFile, startedFile };
}

function argBlocks(text: string): string[][] {
  return text
    .split("---\n")
    .map((block) => block.split("\n").filter(Boolean))
    .filter((block) => block.length > 0);
}

const setBlocks = (text: string) => argBlocks(text).filter((b) => b.includes("set"));
const wakeBlocks = (text: string) => argBlocks(text).filter((b) => b[0] === "orchestration");

async function waitForFile(path: string, timeoutMs = 8_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      await readFile(path, "utf8");
      return;
    } catch {
      await Bun.sleep(20);
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}

describe("POST /api/items/:uid/answers with a stubbed orca executable", () => {
  test("records an option answer bound to its question, then wakes the bot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: cli });
      const answered = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.body)).toEqual({ ok: true, state: "answered" });
      const blocks = setBlocks(await readFile(argsFile, "utf8"));
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toEqual([
        "bot",
        "item",
        "set",
        "--id",
        "itm_ans",
        "--comment=Red",
        "--status",
        "in-progress",
        "--expected-version",
        "7",
        "--json",
      ]);
      const wakes = wakeBlocks(await readFile(argsFile, "utf8"));
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toEqual([
        "orchestration",
        "send",
        "--to",
        "bot:atlas",
        "--chat",
        "new",
        "--type",
        "handoff",
        "--subject",
        "Answer recorded on item #12",
        "--body",
        'The pending question on item #12 was answered from the board: "Red". The item is back In progress with the answer recorded as a comment.',
        "--json",
      ]);

      const free = await postAnswer(board, "itm_ans", {
        answer: "  Neither, thanks  ",
        questionId: "e1",
      });
      expect(free.status).toBe(200);
      const after = setBlocks(await readFile(argsFile, "utf8"));
      expect(after).toHaveLength(2);
      expect(after[1]).toContain("--comment=Neither, thanks");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a dash-leading answer is recorded verbatim as data", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: cli });
      const answered = await postAnswer(board, "itm_ans", {
        answer: "--flag-like answer",
        questionId: "e1",
      });
      expect(answered.status).toBe(200);
      const blocks = setBlocks(await readFile(argsFile, "utf8"));
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toContain("--comment=--flag-like answer");
      expect(blocks[0]).not.toContain("--flag-like answer");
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
        { answer: "Red", questionId: "e1" },
        { origin: "https://evil.example" },
      );
      expect(foreign.status).toBe(403);
      const plain = await postAnswer(
        board,
        "itm_ans",
        { answer: "Red", questionId: "e1" },
        { contentType: "text/plain" },
      );
      expect(plain.status).toBe(415);
      const evilHost = await postAnswer(
        board,
        "itm_ans",
        { answer: "Red", questionId: "e1" },
        { host: `evil.example:${board.port}` },
      );
      expect(evilHost.status).toBe(403);
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(0);

      const sameOrigin = await postAnswer(
        board,
        "itm_ans",
        { answer: "Red", questionId: "e1" },
        { origin: `http://127.0.0.1:${board.port}` },
      );
      expect(sameOrigin.status).toBe(200);
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fresh-read validation refuses stale, answered-under-way and question-less items", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: cli });
      expect(
        (await postAnswer(board, "itm_missing", { answer: "Red", questionId: "e1" })).status,
      ).toBe(404);
      expect(
        (await postAnswer(board, "itm_prog", { answer: "Red", questionId: "e1" })).status,
      ).toBe(409);
      expect((await postAnswer(board, "itm_noq", { answer: "Red", questionId: "e1" })).status).toBe(
        409,
      );
      // A question id that is not the pending one must not take the answer.
      expect((await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e9" })).status).toBe(
        409,
      );
      // A missing client question id cannot bind, even to a pending question.
      expect((await postAnswer(board, "itm_ans", { answer: "Red" })).status).toBe(409);
      // A pending question with no id on the item side cannot be bound either.
      expect(
        (await postAnswer(board, "itm_noid", { answer: "Red", questionId: "e1" })).status,
      ).toBe(409);
      expect((await postAnswer(board, "itm_ans", { answer: "   ", questionId: "e1" })).status).toBe(
        400,
      );
      expect((await postAnswer(board, "itm_ans", { answer: 42 })).status).toBe(400);
      expect(
        (
          await postAnswer(board, "itm_ans", {
            answer: "x".repeat(MAX_ANSWER_LENGTH + 1),
            questionId: "e1",
          })
        ).status,
      ).toBe(400);
      expect((await postAnswer(board, "--help", { answer: "Red" })).status).toBe(400);
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("complex items refuse every board answer with no write call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: cli });
      // Two questions (even sharing the ask id) and a pick-several question are
      // complex: the answer route conflicts and the stub CLI sees no write.
      expect(
        (await postAnswer(board, "itm_twoq", { answer: "Red", questionId: "e1" })).status,
      ).toBe(409);
      expect(
        (await postAnswer(board, "itm_multisel", { answer: "Red", questionId: "e1" })).status,
      ).toBe(409);
      expect(
        (await postAnswer(board, "itm_twoq", { answer: "Red", questionId: "e9" })).status,
      ).toBe(409);
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(0);
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("malformed asks refuse every board answer with no write call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const board = await startBoard({ ORCA_CLI: cli });
      // A malformed decision poisons the whole ask: the lone good decision in
      // itm_bad2 must not become answerable, and itm_bad1 is malformed alone.
      expect(
        (await postAnswer(board, "itm_bad2", { answer: "Red", questionId: "e1" })).status,
      ).toBe(409);
      expect(
        (await postAnswer(board, "itm_bad1", { answer: "Red", questionId: "e1" })).status,
      ).toBe(409);
      // Present non-array decisions with valid text, ask event in history:
      // malformed, never text-only, and never uncertain from the history fallback.
      expect(
        (await postAnswer(board, "itm_baddec", { answer: "nova", questionId: "e1" })).status,
      ).toBe(409);
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(0);
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a CLI failure stays generic to the client and logs only fixed codes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir, {
        setExit: 1,
        setStderr: 'boom \\"Red\\" atlas-home-session http://x.test/y Red',
      });
      const board = await startBoard({ ORCA_CLI: cli });
      const answered = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(answered.status).toBe(502);
      expect(JSON.parse(answered.body)).toEqual({
        ok: false,
        error: "Could not send the answer. Try again.",
      });
      const expected = "[orca-board] answer_failed stage=record code=exit exit=1";
      const deadline = Date.now() + 5_000;
      while (!board.stderrText().includes(expected) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      const log = board.stderrText();
      const line = log.split("\n").find((l) => l.includes("answer_failed"));
      expect(line).toBe(expected);
      for (const secret of ["boom", "Red", "atlas-home-session", "x.test"]) {
        expect(line).not.toContain(secret);
        expect(answered.body).not.toContain(secret);
      }
      // A failed record never reaches the wake mail.
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed wake mail returns recorded_not_woken with a one-use receipt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeFakeOrca(dir, {
        wakeFailTimes: 1,
        wakeStderr: 'mail boom \\"Red\\" atlas-home-session http://x.test/y',
      });
      const board = await startBoard({ ORCA_CLI: cli });
      const answered = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(answered.status).toBe(200);
      const body = JSON.parse(answered.body) as {
        ok: boolean;
        state?: string;
        receipt?: unknown;
      };
      expect(body.ok).toBe(true);
      expect(body.state).toBe("recorded_not_woken");
      expect(typeof body.receipt).toBe("string");
      const receipt = body.receipt as string;
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
      const expected = "[orca-board] answer_wake_failed stage=wake code=exit exit=1";
      const deadline = Date.now() + 5_000;
      while (!board.stderrText().includes(expected) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      const line = board
        .stderrText()
        .split("\n")
        .find((l) => l.includes("answer_wake_failed"));
      expect(line).toBe(expected);
      for (const secret of ["boom", "Red", "atlas-home-session", "x.test"]) {
        expect(line).not.toContain(secret);
      }

      // A wrong receipt sends no mail; the issued one wakes exactly once.
      const bogus = await postWake(board, "itm_ans", "bogus-receipt");
      expect(bogus.status).toBe(404);
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
      // The same receipt presented for a different item is rejected too.
      const wrongItem = await postWake(board, "itm_prog", receipt);
      expect(wrongItem.status).toBe(404);
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
      const woke = await postWake(board, "itm_ans", receipt);
      expect(woke.status).toBe(200);
      expect(JSON.parse(woke.body)).toEqual({ ok: true, state: "answered" });
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(2);
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
      // The consumed receipt cannot wake again.
      const again = await postWake(board, "itm_ans", receipt);
      expect(again.status).toBe(404);
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("POST answers retries with a stateful stubbed orca", () => {
  test("re-POST after a confirmed write writes nothing and wakes nothing; the receipt wakes alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, { wakeFailures: 1 });
      const board = await startBoard({ ORCA_CLI: cli });
      const first = JSON.parse(
        (await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" })).body,
      ) as { state: string; receipt: string };
      expect(first.state).toBe("recorded_not_woken");
      // Repeating the original POST: no second write, no wake from this route, and
      // the entry's existing live receipt comes back unchanged (never replaced).
      const retry = JSON.parse(
        (await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" })).body,
      ) as { state: string; receipt: string };
      expect(retry.state).toBe("recorded_not_woken");
      expect(retry.receipt).toBe(first.receipt);
      let text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(1);
      const woke = await postWake(board, "itm_ans", retry.receipt);
      expect(woke.status).toBe(200);
      expect(JSON.parse(woke.body)).toEqual({ ok: true, state: "answered" });
      text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(2);
      // Already woken by this process: a further re-POST reports already-sent with
      // no new receipt, no second write, and no second wake mail.
      const again = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(again.status).toBe(200);
      expect(JSON.parse(again.body)).toEqual({ ok: true, state: "answered" });
      text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("history alone never mints a receipt: no ledger entry stays uncertain", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, { historyMode: "specific" });
      const board = await startBoard({ ORCA_CLI: cli });
      // The specific recorded comment is right there in history, but this process
      // made no attempt: no receipt, no wake, no write, uncertain again.
      const retry = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(retry.status).toBe(502);
      expect(JSON.parse(retry.body).code).toBe("uncertain");
      const text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(0);
      expect(wakeBlocks(text)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an older question's identical answer does not authorize or block the newer one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, { historyMode: "older-borrow" });
      const board = await startBoard({ ORCA_CLI: cli });
      // Question e9 is pending with the same answer text already used for e1:
      // the e9 submission binds to e9 (version 5) and writes normally.
      const answered = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e9" });
      expect(answered.status).toBe(200);
      expect(JSON.parse(answered.body)).toEqual({ ok: true, state: "answered" });
      const text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(setBlocks(text)[0]).toContain("--expected-version");
      expect(setBlocks(text)[0]).toContain("5");
      expect(wakeBlocks(text)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a stale expected-version surfaces the plain conflict with no wake mail", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, { staleVersionReject: true });
      const board = await startBoard({ ORCA_CLI: cli });
      const raced = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(raced.status).toBe(409);
      expect(JSON.parse(raced.body)).toEqual({
        ok: false,
        error: "That item is not waiting for an answer.",
      });
      const text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(setBlocks(text)[0]).toContain("--expected-version");
      expect(wakeBlocks(text)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each(["lookalike-before", "lookalike-other"] as const)(
    "a same-text lookalike comment (%s) does not authorize a wake",
    async (historyMode) => {
      const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
      try {
        const { cli, argsFile } = await writeStatefulOrca(dir, { historyMode });
        const board = await startBoard({ ORCA_CLI: cli });
        const retry = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
        // The specific recorded comment cannot be established: uncertain again,
        // and neither a write nor a wake happens.
        expect(retry.status).toBe(502);
        expect(JSON.parse(retry.body).code).toBe("uncertain");
        const text = await readFile(argsFile, "utf8");
        expect(setBlocks(text)).toHaveLength(0);
        expect(wakeBlocks(text)).toHaveLength(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("a timeout after a possible commit is uncertain, and the retry writes at most once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, { setSleepSec: 2 });
      const board = await startBoard({ ORCA_CLI: cli, ORCA_CLI_TIMEOUT_MS: "400" });
      const first = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(first.status).toBe(502);
      expect(JSON.parse(first.body)).toEqual({
        ok: false,
        error: "This answer may already have been recorded. Check the board before trying again.",
        code: "uncertain",
      });
      const expected = "[orca-board] answer_failed stage=record code=timeout";
      const deadline = Date.now() + 5_000;
      while (!board.stderrText().includes(expected) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(board.stderrText()).toContain(expected);
      // The record call timed out before returning anything, so the attempt knows
      // no event ID: the retry stays uncertain even though the write committed.
      // No second write, no wake, no receipt.
      const retry = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(retry.status).toBe(502);
      expect(JSON.parse(retry.body).code).toBe("uncertain");
      const text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an identical retry of a timed-out attempt keeps its entry and writes nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      // The record call stalls before committing: the retry read still shows the
      // question pending, and the ledger consult must stop a second write.
      const { cli, argsFile } = await writeStatefulOrca(dir, { setSleepBeforeMarkerSec: 2 });
      const board = await startBoard({ ORCA_CLI: cli, ORCA_CLI_TIMEOUT_MS: "400" });
      const first = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(JSON.parse(first.body).code).toBe("uncertain");
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
      const retry = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(retry.status).toBe(502);
      expect(JSON.parse(retry.body).code).toBe("uncertain");
      let text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(0);
      // The original entry is still the one present: even after an independent
      // commit lands, the retry stays uncertain instead of writing again.
      await writeFile(join(dir, "answered.txt"), "");
      await writeFile(join(dir, "answer.txt"), "Red");
      const again = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(JSON.parse(again.body).code).toBe("uncertain");
      text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a proven-match retry promotes the entry and its receipt redeems once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      // The record prints its result (events e1, e2) then stalls: the timeout
      // carries e2 into the ledger entry, and the retry's fresh read matches it.
      const { cli, argsFile } = await writeStatefulOrca(dir, {
        setReturnsEvents: true,
        setPrintsBeforeSleep: true,
        setSleepSec: 3,
      });
      const board = await startBoard({ ORCA_CLI: cli, ORCA_CLI_TIMEOUT_MS: "400" });
      const first = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(JSON.parse(first.body).code).toBe("uncertain");
      const retry = JSON.parse(
        (await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" })).body,
      ) as { state: string; receipt: string };
      expect(retry.state).toBe("recorded_not_woken");
      let text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(0);
      // Promotion happened before issuance, so the receipt redeems at the wake
      // endpoint with exactly one wake mail and no second write.
      const woke = await postWake(board, "itm_ans", retry.receipt);
      expect(woke.status).toBe(200);
      expect(JSON.parse(woke.body)).toEqual({ ok: true, state: "answered" });
      text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(1);
      // The consumed receipt cannot redeem twice.
      expect((await postWake(board, "itm_ans", retry.receipt)).status).toBe(404);
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an independent same-text answer does not authorize a timed-out attempt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, { setSleepBeforeMarkerSec: 2 });
      const board = await startBoard({ ORCA_CLI: cli, ORCA_CLI_TIMEOUT_MS: "400" });
      const first = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(JSON.parse(first.body).code).toBe("uncertain");
      // An independent actor answers with the same text at the same starting
      // version (comment + move, landing at version 5): still not this attempt's
      // proven write, because the attempt knows no event ID of its own.
      await writeFile(join(dir, "answered.txt"), "");
      await writeFile(join(dir, "answer.txt"), "Red");
      const retry = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(retry.status).toBe(502);
      expect(JSON.parse(retry.body).code).toBe("uncertain");
      const text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a live unproven uncertain entry returns uncertain even with the ask gone from history", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, {
        setSleepSec: 2,
        historyMode: "ask-removed",
      });
      const board = await startBoard({ ORCA_CLI: cli, ORCA_CLI_TIMEOUT_MS: "400" });
      const first = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(JSON.parse(first.body).code).toBe("uncertain");
      // The retry read shows the committed item with no ask event in its history:
      // the live uncertain entry page still returns uncertain directly (not a
      // plain conflict), with no write, no wake, no receipt, entry intact.
      const retry = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(retry.status).toBe(502);
      expect(JSON.parse(retry.body).code).toBe("uncertain");
      let text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(0);
      const again = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(JSON.parse(again.body).code).toBe("uncertain");
      text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a wake timeout after a captured event ID keeps the receipt bound to that event", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, {
        setReturnsEvents: true,
        wakeSleepSec: 2,
      });
      const board = await startBoard({ ORCA_CLI: cli, ORCA_CLI_TIMEOUT_MS: "400" });
      // The record returns event e2; the wake then times out. The receipt is bound
      // to that captured event and to this ledger attempt.
      const first = JSON.parse(
        (await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" })).body,
      ) as { state: string; receipt: string };
      expect(first.state).toBe("recorded_not_woken");
      // A retry POST returns the same live receipt, never a replacement.
      const retry = JSON.parse(
        (await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" })).body,
      ) as { state: string; receipt: string };
      expect(retry.state).toBe("recorded_not_woken");
      expect(retry.receipt).toBe(first.receipt);
      // The wake retry is accepted against the entry (its mail times out again, so
      // a fresh receipt comes back) — proof the entry check passed with event e2.
      const woke = JSON.parse((await postWake(board, "itm_ans", first.receipt)).body) as {
        state: string;
        receipt: string;
      };
      expect(woke.state).toBe("recorded_not_woken");
      expect(woke.receipt).not.toBe(first.receipt);
      const text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("overlapping identical POSTs share one write, one wake, and the same receipt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, {
        setSleepSec: 1,
        wakeFailures: 1,
      });
      const board = await startBoard({ ORCA_CLI: cli });
      const [a, b] = await Promise.all([
        postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" }),
        postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" }),
      ]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      const bodyA = JSON.parse(a.body) as { state: string; receipt: string };
      const bodyB = JSON.parse(b.body) as { state: string; receipt: string };
      expect(bodyA.state).toBe("recorded_not_woken");
      expect(bodyB).toEqual(bodyA);
      const text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a receipt from a superseded attempt sends nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, {
        repending: true,
        wakeFailures: 1,
      });
      const board = await startBoard({ ORCA_CLI: cli });
      const first = JSON.parse(
        (await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" })).body,
      ) as { state: string; receipt: string };
      expect(first.state).toBe("recorded_not_woken");
      // The same question is pending again at version 5: a resubmission starts a
      // newer attempt, writes again, and wakes successfully.
      const second = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(JSON.parse(second.body)).toEqual({ ok: true, state: "answered" });
      expect(setBlocks(await readFile(argsFile, "utf8"))).toHaveLength(2);
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(2);
      // The first attempt's receipt no longer matches the live entry: no mail.
      const stale = await postWake(board, "itm_ans", first.receipt);
      expect(stale.status).toBe(404);
      expect(wakeBlocks(await readFile(argsFile, "utf8"))).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a timed-out attempt at the wrong resulting version stays uncertain, no wake", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      // The write commits but the item lands at version 8, not the 3 + 2 = 5 the
      // version-checked write would produce: the retry must not correlate.
      const { cli, argsFile } = await writeStatefulOrca(dir, {
        setSleepSec: 2,
        commitVersion: 8,
      });
      const board = await startBoard({ ORCA_CLI: cli, ORCA_CLI_TIMEOUT_MS: "400" });
      const first = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(JSON.parse(first.body).code).toBe("uncertain");
      const retry = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(retry.status).toBe(502);
      expect(JSON.parse(retry.body).code).toBe("uncertain");
      const text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("overlapping identical POSTs produce one write and one wake", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, { setSleepSec: 1 });
      const board = await startBoard({ ORCA_CLI: cli });
      const [a, b] = await Promise.all([
        postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" }),
        postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" }),
      ]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(JSON.parse(a.body)).toEqual({ ok: true, state: "answered" });
      expect(JSON.parse(b.body)).toEqual({ ok: true, state: "answered" });
      const text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      expect(wakeBlocks(text)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a POST and a double wake-only call during a slowed wake send nothing twice", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile } = await writeStatefulOrca(dir, {
        wakeFailures: 1,
        wakeSleepSec: 2,
      });
      const board = await startBoard({ ORCA_CLI: cli });
      const first = JSON.parse(
        (await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" })).body,
      ) as { state: string; receipt: string };
      expect(first.state).toBe("recorded_not_woken");
      const waking = postWake(board, "itm_ans", first.receipt);
      // Wait until the wake mail is actually being sent (second orchestration call).
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const text = await readFile(argsFile, "utf8");
        if (wakeBlocks(text).length >= 2) break;
        await Bun.sleep(25);
      }
      // An answer POST during the wake gets the plain already-sending state: no
      // new receipt, no second write, no second mail.
      const during = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(during.status).toBe(409);
      expect(JSON.parse(during.body).ok).toBe(false);
      // A second wake-only call with the same (now consumed) receipt is rejected.
      const secondWake = await postWake(board, "itm_ans", first.receipt);
      expect(secondWake.status).toBe(404);
      const woke = await waking;
      expect(woke.status).toBe(200);
      expect(JSON.parse(woke.body)).toEqual({ ok: true, state: "answered" });
      const text = await readFile(argsFile, "utf8");
      expect(setBlocks(text)).toHaveLength(1);
      // One failed wake (the original POST) and one successful wake, never more.
      expect(wakeBlocks(text)).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an older in-flight detail read cannot refill the cache after an answer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-answer-"));
    try {
      const { cli, argsFile, startedFile } = await writeStatefulOrca(dir, {
        slowFirstShowSec: 2,
      });
      const board = await startBoard({ ORCA_CLI: cli });
      const host = `127.0.0.1:${board.port}`;
      const firstGet = httpRequest(board.port, "GET", "/api/items/itm_ans", undefined, host);
      await waitForFile(startedFile);
      const answered = await postAnswer(board, "itm_ans", { answer: "Red", questionId: "e1" });
      expect(answered.status).toBe(200);
      const first = await firstGet;
      expect(first.status).toBe(200);
      // Immediately after, inside any cache window: the stale reply must not be served.
      const second = JSON.parse(
        (await httpRequest(board.port, "GET", "/api/items/itm_ans", undefined, host)).body,
      );
      expect(second.ok).toBe(true);
      expect(second.item.status).toBe("in_progress");
      expect(second.item.questions).toEqual([]);
      const shows = argBlocks(await readFile(argsFile, "utf8")).filter((b) =>
        b.join(" ").includes("item show"),
      );
      expect(shows.length).toBeGreaterThanOrEqual(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /api/items/:uid/answers in fixture mode", () => {
  test("records in memory only; a repeat POST conflicts and never writes twice", async () => {
    const board = await startBoard({
      ORCA_BOARD_FIXTURE: "fixtures/items.json",
      // A CLI that cannot run proves fixture mode never calls it.
      ORCA_CLI: "/nonexistent/orca",
    });
    const host = `127.0.0.1:${board.port}`;
    // Cache the details before answering, so a stale reply would show up here.
    const before = await httpRequest(board.port, "GET", "/api/items/itm_101", undefined, host);
    expect(JSON.parse(before.body).item.status).toBe("needs_you");

    const answered = await postAnswer(board, "itm_101", { answer: "Option A", questionId: "e5" });
    expect(answered.status).toBe(200);
    expect(JSON.parse(answered.body)).toEqual({ ok: true, state: "answered" });

    const list = JSON.parse(
      (await httpRequest(board.port, "GET", "/api/items", undefined, host)).body,
    );
    const card = list.items.find((i: { id: string }) => i.id === "itm_101");
    expect(card.status).toBe("in_progress");
    expect(card.questions).toEqual([]);

    const detail = JSON.parse(
      (await httpRequest(board.port, "GET", "/api/items/itm_101", undefined, host)).body,
    );
    expect(detail.item.status).toBe("in_progress");
    expect(detail.item.questions).toEqual([]);

    // The same worker test submission again: the answers route is never a wake
    // retry, so the repeat is a plain conflict with no second write.
    const retry = await postAnswer(board, "itm_101", { answer: "Option A", questionId: "e5" });
    expect(retry.status).toBe(409);
    // A different answer, or the wrong question, conflicts with the recorded one.
    expect(
      (await postAnswer(board, "itm_101", { answer: "Option B", questionId: "e5" })).status,
    ).toBe(409);
    expect(
      (await postAnswer(board, "itm_101", { answer: "Option A", questionId: "e9" })).status,
    ).toBe(409);
    expect((await postAnswer(board, "itm_102", { answer: "x" })).status).toBe(409);
    expect((await postAnswer(board, "itm_999", { answer: "x" })).status).toBe(404);
    expect((await postAnswer(board, "itm_201", { answer: " " })).status).toBe(400);
  });
});
