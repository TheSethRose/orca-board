import { MAX_ANSWER_LENGTH } from "./board";
import { CreateFailedError, envelopeMessage, failureDetail, parseBotHomeChatId } from "./new-card";
import { CliError, type Runner, type RunResult } from "./orca";

/** Body of POST /api/items/:uid/answers. */
export type AnswerResponse = { ok: true } | { ok: false; error: string };

export interface AnswerInput {
  answer: string;
}

export class AnswerValidationError extends Error {}

/** Which step of an answer failed, for the server log line. */
export type AnswerStage = "chat lookup" | "item answer" | "wake" | "spawn";

/**
 * The answer was recorded, but the wake mail to the owning bot could not be sent.
 * Like a new card whose wake POST failed, the answer still counts as sent; this only
 * feeds the server log line. `detail` is sanitized CLI error text, log-only.
 */
export class AnswerWakeError extends Error {
  readonly detail?: string;
  readonly stage?: AnswerStage;
  readonly exitCode?: number;

  constructor(
    message: string,
    options: { detail?: string; stage?: AnswerStage; exitCode?: number } = {},
  ) {
    super(message);
    this.detail = options.detail;
    this.stage = options.stage;
    this.exitCode = options.exitCode;
  }
}

/**
 * The CLI definitely did not record the answer (non-zero exit, or an `ok:false` reply).
 * `detail` is sanitized CLI error text for the server log only; it is never sent to
 * the browser. `stage` and `exitCode` say where the call failed.
 */
export class AnswerFailedError extends Error {
  readonly detail?: string;
  readonly stage?: AnswerStage;
  readonly exitCode?: number;

  constructor(
    message: string,
    options: { detail?: string; stage?: AnswerStage; exitCode?: number } = {},
  ) {
    super(message);
    this.detail = options.detail;
    this.stage = options.stage;
    this.exitCode = options.exitCode;
  }
}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads the request body. The answer is required once trimmed and capped for a short box. */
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
  return { answer };
}

/** Values that must never reach the server log from a failed answer. */
function logSecrets(answer: string, sessionId?: string): string[] {
  const secrets = [...(sessionId ? [sessionId] : []), answer];
  if (answer.trim() !== answer) secrets.push(answer.trim());
  return secrets;
}

/**
 * Runs one answer-stage CLI call. A runner failure becomes a definite failure whose
 * detail is only the safe error code: spawn failures (the CLI cannot start) get the
 * "spawn" stage, other runner failures keep the call's stage.
 */
async function runAnswerCall(
  run: Runner,
  args: string[],
  stage: "chat lookup" | "item answer" | "wake",
  message: string,
  env?: Record<string, string>,
): Promise<RunResult> {
  try {
    return await run(args, undefined, env);
  } catch (error) {
    if (error instanceof CliError) {
      const spawn =
        error.code !== undefined && error.code !== "timeout" && error.code !== "canceled";
      throw new AnswerFailedError(message, {
        detail: error.code,
        stage: spawn ? "spawn" : stage,
      });
    }
    throw error;
  }
}

/**
 * Records Seth's answer on a Needs-you item the way Orca's own quick reply does: a
 * comment carrying the answer, with the item moved back to In progress, then a handoff
 * mail to the owning bot's item chat so it wakes on the answer. The CLI only accepts
 * item writes from a bot's own chat, named by ORCA_AGENT_SESSION_ID in the call's
 * environment, and the board has no bot session (under launchd it has none at all),
 * so the write names the owning bot's home chat, whose id is its session id. The mail
 * needs no caller session. A failed mail throws AnswerWakeError instead: the answer
 * is already recorded, so it still counts as sent. Errors stay plain to the browser:
 * they never echo the answer back.
 */
export async function answerItem(
  run: Runner,
  input: { uid: string; owner: string; number: number | null; answer: string },
): Promise<void> {
  const lookupSecrets = logSecrets(input.answer);
  const chats = await runAnswerCall(
    run,
    ["bot", "chats", "--bot", input.owner, "--json"],
    "chat lookup",
    "The Orca CLI could not find the bot's home chat.",
  );
  if (chats.code !== 0) {
    throw new AnswerFailedError("The Orca CLI could not find the bot's home chat.", {
      detail: failureDetail(chats.stderr, chats.stdout, lookupSecrets),
      stage: "chat lookup",
      exitCode: chats.code,
    });
  }
  let sessionId: string;
  try {
    sessionId = parseBotHomeChatId(chats.stdout, input.owner, lookupSecrets);
  } catch (error) {
    if (error instanceof CreateFailedError) {
      throw new AnswerFailedError("The Orca CLI could not find the bot's home chat.", {
        detail: error.detail,
        stage: "chat lookup",
        exitCode: error.exitCode,
      });
    }
    throw error;
  }
  const secrets = logSecrets(input.answer, sessionId);
  const { stdout, stderr, code } = await runAnswerCall(
    run,
    [
      "bot",
      "item",
      "set",
      "--id",
      input.uid,
      "--comment",
      input.answer,
      "--status",
      "in-progress",
      "--json",
    ],
    "item answer",
    "The Orca CLI could not record the answer.",
    { ORCA_AGENT_SESSION_ID: sessionId },
  );
  // A non-zero exit is a definite failure, whatever the reply says.
  if (code !== 0) {
    throw new AnswerFailedError("The Orca CLI could not record the answer.", {
      detail: failureDetail(stderr, stdout, secrets),
      stage: "item answer",
      exitCode: code,
    });
  }
  // Exit 0 with an `ok:false` envelope is still a definite failure. Any other exit-0
  // reply counts as recorded: a retry is safe, and re-answering a cleared question is
  // refused by the item's new status before it ever reaches the CLI again.
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return;
  }
  if (isObject(data) && data.ok === false) {
    throw new AnswerFailedError("The Orca CLI could not record the answer.", {
      detail: envelopeMessage(data, secrets),
      stage: "item answer",
      exitCode: 0,
    });
  }
  await wakeOwner(run, input, secrets);
}

/**
 * Mails the owning bot a handoff about its item, landing in the chat that owns the
 * item, so the bot wakes on Seth's answer the way an answer in Orca wakes it. Any
 * failure becomes an AnswerWakeError: the answer is recorded either way.
 */
async function wakeOwner(
  run: Runner,
  input: { owner: string; number: number | null; answer: string },
  secrets: readonly string[],
): Promise<void> {
  const label = input.number === null ? "an item" : `item #${input.number}`;
  const args = [
    "orchestration",
    "send",
    "--to",
    `bot:${input.owner}`,
    ...(input.number === null ? [] : ["--item", String(input.number)]),
    "--type",
    "handoff",
    "--subject",
    `Answer recorded on ${label}`,
    "--body",
    `The pending question on ${label} was answered from the board: "${input.answer}". The item is back In progress with the answer recorded as a comment.`,
    "--json",
  ];
  const fail = (detail?: string, stage?: AnswerStage, exitCode?: number): never => {
    throw new AnswerWakeError("The Orca CLI could not wake the bot.", { detail, stage, exitCode });
  };
  let sent: RunResult;
  try {
    sent = await runAnswerCall(run, args, "wake", "The Orca CLI could not wake the bot.");
  } catch (error) {
    if (error instanceof AnswerFailedError) fail(error.detail, error.stage, error.exitCode);
    throw error;
  }
  if (sent.code !== 0) {
    fail(failureDetail(sent.stderr, sent.stdout, secrets), "wake", sent.code);
  }
  let data: unknown;
  try {
    data = JSON.parse(sent.stdout);
  } catch {
    return;
  }
  if (isObject(data) && data.ok === false) {
    fail(envelopeMessage(data, secrets), "wake", 0);
  }
}
