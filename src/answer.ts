import { MAX_ANSWER_LENGTH } from "./board";
import { CreateFailedError, parseBotHomeChatId } from "./new-card";
import { CliError, type Runner, type RunResult } from "./orca";

/**
 * Body of POST /api/items/:uid/answers and .../answers/wake. `state:"answered"` is
 * recorded and woken; `state:"recorded_not_woken"` is recorded but the wake mail
 * failed and carries a one-use `receipt` for the wake-only retry endpoint.
 * `code:"uncertain"` marks a write that may have landed.
 */
export type AnswerResponse =
  | { ok: true; state: "answered" }
  | { ok: true; state: "recorded_not_woken"; receipt: string }
  | { ok: false; error: string; code?: "uncertain" };

export interface AnswerInput {
  answer: string;
  /** The pending question's id (`question.eventId`), or null when the client has none. */
  questionId: string | null;
}

export class AnswerValidationError extends Error {}

/** Which step of an answer failed. Log-only, with a fixed error code; never free text. */
export type AnswerStage = "lookup" | "record" | "wake";

/** Fixed log codes for an answer failure. No CLI text ever reaches the log from this path. */
export type AnswerErrorCode = "exit" | "bad_reply" | "spawn" | "timeout" | "canceled";

/**
 * The answer was not (or may not have been) recorded. A `timeout` at the record stage
 * is uncertain: the write may have committed before the CLI stopped answering.
 */
export class AnswerFailedError extends Error {
  readonly stage: AnswerStage;
  readonly code: AnswerErrorCode;
  readonly exitCode?: number;
  /**
   * The recorded comment's event ID recovered from output the CLI wrote before a
   * timeout stopped the call, when one was provably there; null when none was.
   */
  readonly commentEventId: string | null;

  constructor(
    message: string,
    options: {
      stage: AnswerStage;
      code: AnswerErrorCode;
      exitCode?: number;
      commentEventId?: string | null;
    },
  ) {
    super(message);
    this.stage = options.stage;
    this.code = options.code;
    this.exitCode = options.exitCode;
    this.commentEventId = options.commentEventId ?? null;
  }
}

/** The answer is recorded, but the wake mail to the owning bot could not be sent. */
export class AnswerWakeError extends Error {
  readonly stage: AnswerStage;
  readonly code: AnswerErrorCode;
  readonly exitCode?: number;

  constructor(
    message: string,
    options: { stage: AnswerStage; code: AnswerErrorCode; exitCode?: number },
  ) {
    super(message);
    this.stage = options.stage;
    this.code = options.code;
    this.exitCode = options.exitCode;
  }
}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Longest question id accepted from a client; real ids are event ids or short tokens. */
const MAX_QUESTION_ID_LENGTH = 128;

/**
 * Reads the request body. The answer is required once trimmed and capped for a short
 * box; `questionId` is the pending question the client saw, when it has one.
 */
export function parseAnswerInput(value: unknown): AnswerInput {
  if (!isObject(value)) throw new AnswerValidationError("Send the answer as JSON.");
  if (typeof value.answer !== "string") {
    throw new AnswerValidationError("Send the answer as text.");
  }
  const answer = value.answer.trim();
  if (!answer) throw new AnswerValidationError("Write an answer first.");
  if (answer.length > MAX_ANSWER_LENGTH) {
    throw new AnswerValidationError("That answer is too long.");
  }
  let questionId: string | null = null;
  if (value.questionId !== undefined && value.questionId !== null) {
    if (typeof value.questionId !== "string") {
      throw new AnswerValidationError("Send the question id as text.");
    }
    const trimmed = value.questionId.trim();
    if (trimmed.length > MAX_QUESTION_ID_LENGTH) {
      throw new AnswerValidationError("That question id is too long.");
    }
    questionId = trimmed === "" ? null : trimmed;
  }
  return { answer, questionId };
}

/** Maps a runner failure to one fixed log code. Spawn errnos all read as "spawn". */
function codeOf(error: CliError): AnswerErrorCode {
  if (error.code === "timeout") return "timeout";
  if (error.code === "canceled") return "canceled";
  return "spawn";
}

/**
 * Runs one answer-stage CLI call. A runner failure becomes a failure carrying only
 * the stage and a fixed code; no CLI text crosses into a log line from this path.
 */
async function runAnswerCall(
  run: Runner,
  args: string[],
  stage: AnswerStage,
  message: string,
  env?: Record<string, string>,
): Promise<RunResult> {
  try {
    return await run(args, undefined, env);
  } catch (error) {
    if (error instanceof CliError) {
      // Best-effort only: an event ID is carried solely when the collected stdout
      // provably contains one; nothing is ever invented.
      const commentEventId =
        error.code === "timeout" && error.stdout ? commentEventIdOf(error.stdout) : null;
      throw new AnswerFailedError(message, { stage, code: codeOf(error), commentEventId });
    }
    throw error;
  }
}

/** True when an exit-0 CLI reply is an `ok:false` envelope: a definite failure. */
function isFailureEnvelope(stdout: string): boolean {
  try {
    const data: unknown = JSON.parse(stdout);
    return isObject(data) && data.ok === false;
  } catch {
    return false;
  }
}

/**
 * This write's own comment event id from a record reply, extracted only from
 * identity that proves this call created it: a successful envelope
 * (`ok:true` with a result object, the same shape the completed record path
 * accepts) carrying an explicit comment event field. An events list or history
 * dump never counts — its last commented event may belong to anyone — and any
 * reply without that proof yields null, leaving the attempt unproven.
 */
function commentEventIdOf(stdout: string): string | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObject(data) || data.ok !== true || !isObject(data.result)) return null;
  const result = data.result;
  for (const field of ["commentEventId", "commentId"] as const) {
    const value = result[field];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  if (
    isObject(result.comment) &&
    typeof result.comment.id === "string" &&
    result.comment.id.trim() !== ""
  ) {
    return result.comment.id;
  }
  return null;
}

/**
 * Records an answer on a Needs-you item and wakes the owning bot: recordAnswer,
 * then the wake mail. A failed wake throws AnswerWakeError with the answer
 * already recorded; the returned comment event id is then lost, so callers that
 * need it for receipt binding use recordAnswer and wakeItemOwner directly.
 */
export async function answerItem(
  run: Runner,
  input: {
    uid: string;
    owner: string;
    number: number | null;
    answer: string;
    expectedVersion: number;
  },
): Promise<string | null> {
  const commentEventId = await recordAnswer(run, input);
  await wakeItemOwner(run, input);
  return commentEventId;
}

/**
 * The record step alone: records the answer, returns the recorded comment's event
 * id when the CLI reply carries one (else null). There is no supported CLI
 * owner-answer operation: the CLI item handlers are only
 * add/set/comment/done/cancel/link/reassign/list/show, none binds an answer to a
 * question, and a clean-environment item write is refused outright. So this is the
 * closest supported write, run as the owning bot's home chat (the CLI accepts item
 * writes only from a bot's own chat, named by ORCA_AGENT_SESSION_ID; the board has
 * no bot session of its own), with the answer text passed inline as
 * `--comment=<text>` so dash-leading text stays data, version-checked with
 * `--expected-version` from the caller's fresh read so a moved question fails
 * instead of taking a stale answer. Exit zero counts as committed even when stdout
 * cannot be parsed; only an `ok:false` envelope at exit zero is a definite failure.
 */
export async function recordAnswer(
  run: Runner,
  input: {
    uid: string;
    owner: string;
    number: number | null;
    answer: string;
    expectedVersion: number;
  },
): Promise<string | null> {
  const chats = await runAnswerCall(
    run,
    ["bot", "chats", "--bot", input.owner, "--json"],
    "lookup",
    "The Orca CLI could not find the bot's home chat.",
  );
  if (chats.code !== 0) {
    throw new AnswerFailedError("The Orca CLI could not find the bot's home chat.", {
      stage: "lookup",
      code: "exit",
      exitCode: chats.code,
    });
  }
  let sessionId: string;
  try {
    sessionId = parseBotHomeChatId(chats.stdout, input.owner);
  } catch (error) {
    if (!(error instanceof CreateFailedError)) throw error;
    throw new AnswerFailedError("The Orca CLI could not find the bot's home chat.", {
      stage: "lookup",
      code: "bad_reply",
    });
  }
  const recorded = await runAnswerCall(
    run,
    [
      "bot",
      "item",
      "set",
      "--id",
      input.uid,
      `--comment=${input.answer}`,
      "--status",
      "in-progress",
      "--expected-version",
      String(input.expectedVersion),
      "--json",
    ],
    "record",
    "The Orca CLI could not record the answer.",
    { ORCA_AGENT_SESSION_ID: sessionId },
  );
  // A non-zero exit is a definite failure, whatever the reply says.
  if (recorded.code !== 0) {
    throw new AnswerFailedError("The Orca CLI could not record the answer.", {
      stage: "record",
      code: "exit",
      exitCode: recorded.code,
    });
  }
  if (isFailureEnvelope(recorded.stdout)) {
    throw new AnswerFailedError("The Orca CLI could not record the answer.", {
      stage: "record",
      code: "bad_reply",
      exitCode: 0,
    });
  }
  return commentEventIdOf(recorded.stdout);
}

/**
 * Mails the owning bot a handoff about its item in a new chat on that bot, so the
 * bot wakes on the recorded answer even when its prior chat has finished: a send
 * aimed at the item's chat (`--item`) is refused then, with nothing sent.
 * Exported so a retry after a failed wake can re-deliver only the wake, with no
 * second answer write. Any failure becomes an AnswerWakeError carrying only a
 * stage, a fixed code, and an exit code.
 */
export async function wakeItemOwner(
  run: Runner,
  input: { owner: string; number: number | null; answer: string },
): Promise<void> {
  const label = input.number === null ? "an item" : `item #${input.number}`;
  const args = [
    "orchestration",
    "send",
    "--to",
    `bot:${input.owner}`,
    "--chat",
    "new",
    "--type",
    "handoff",
    "--subject",
    `Answer recorded on ${label}`,
    "--body",
    `The pending question on ${label} was answered from the board: "${input.answer}". The item is back In progress with the answer recorded as a comment.`,
    "--json",
  ];
  let sent: RunResult;
  try {
    sent = await runAnswerCall(run, args, "wake", "The Orca CLI could not wake the bot.");
  } catch (error) {
    if (error instanceof AnswerFailedError) {
      throw new AnswerWakeError(error.message, {
        stage: error.stage,
        code: error.code,
        exitCode: error.exitCode,
      });
    }
    throw error;
  }
  if (sent.code !== 0) {
    throw new AnswerWakeError("The Orca CLI could not wake the bot.", {
      stage: "wake",
      code: "exit",
      exitCode: sent.code,
    });
  }
  if (isFailureEnvelope(sent.stdout)) {
    throw new AnswerWakeError("The Orca CLI could not wake the bot.", {
      stage: "wake",
      code: "bad_reply",
      exitCode: 0,
    });
  }
}
