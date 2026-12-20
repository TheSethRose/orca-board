import { readFile } from "node:fs/promises";
import { CliError, type Runner, type RunResult } from "./orca";

/** What done means for a card Seth adds by hand: Chief picks it up and links the real work. */
export const CHIEF_DONE_MEANS = "Chief routes it and links the work";

/** How long the wake request may take before the card counts as saved but not woken. */
export const WAKE_TIMEOUT_MS = 3_000;

export interface NewCardInput {
  title: string;
  details: string;
}

/** Body of POST /api/items. `code:"uncertain"` marks a save that may already have happened. */
export type NewCardResponse =
  | { ok: true; number: number; title: string; woken: boolean }
  | { ok: false; error: string; code?: "uncertain" };

export class NewCardValidationError extends Error {}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads the request body. The title is required once trimmed; details are optional markdown. */
export function parseNewCardInput(value: unknown): NewCardInput {
  if (!isObject(value)) throw new NewCardValidationError("Send the title and details as JSON.");
  const title = typeof value.title === "string" ? value.title.trim() : "";
  if (!title) throw new NewCardValidationError("A title is required.");
  const details = value.details ?? "";
  if (typeof details !== "string") {
    throw new NewCardValidationError("Details must be text.");
  }
  return { title, details };
}

/** Which step of a save failed, for the server log line. */
export type CreateStage = "chat lookup" | "item add" | "spawn";

/**
 * The CLI definitely did not create the item (non-zero exit, or an `ok:false` reply).
 * `detail` is sanitized CLI error text for the server log only; it is never sent to
 * the browser. `stage` and `exitCode` say where the call failed.
 */
export class CreateFailedError extends Error {
  readonly detail?: string;
  readonly stage?: CreateStage;
  readonly exitCode?: number;

  constructor(
    message: string,
    options: { detail?: string; stage?: CreateStage; exitCode?: number } = {},
  ) {
    super(message);
    this.detail = options.detail;
    this.stage = options.stage;
    this.exitCode = options.exitCode;
  }
}

/** Longest CLI error text kept for the server log. */
const DETAIL_LIMIT = 500;

/**
 * Makes CLI error text safe for one log line. Spans are found in the original text
 * first (URL-like tokens, matched case-insensitively, and exact secret values),
 * overlapping spans merge, and each merged span is replaced once, so a secret inside
 * or across a URL cannot leave part of the URL behind. Whitespace (newlines included)
 * then collapses to single spaces and the length cap applies.
 */
function sanitizeDetail(text: string, secrets: readonly string[] = []): string | undefined {
  const spans: { start: number; end: number; secret: boolean }[] = [];
  for (const match of text.matchAll(/https?:\/\/\S+/gi)) {
    spans.push({ start: match.index, end: match.index + match[0].length, secret: false });
  }
  for (const secret of secrets) {
    if (!secret) continue;
    for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1)) {
      spans.push({ start: at, end: at + secret.length, secret: true });
    }
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let cursor = 0;
  for (let i = 0; i < spans.length; ) {
    const merged = { ...(spans[i] as { start: number; end: number; secret: boolean }) };
    i++;
    while (i < spans.length && (spans[i] as { start: number }).start <= merged.end) {
      const next = spans[i] as { start: number; end: number; secret: boolean };
      merged.end = Math.max(merged.end, next.end);
      merged.secret = merged.secret || next.secret;
      i++;
    }
    out += text.slice(cursor, merged.start) + (merged.secret ? "[redacted]" : "[url]");
    cursor = merged.end;
  }
  out += text.slice(cursor);
  const collapsed = out.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.slice(0, DETAIL_LIMIT).trimEnd() || undefined;
}

/** The message from a CLI `ok:false` envelope, when the reply carries one. Shared with answers. */
export function envelopeMessage(
  data: unknown,
  secrets: readonly string[] = [],
): string | undefined {
  if (!isObject(data) || data.ok !== false || !isObject(data.error)) return undefined;
  return typeof data.error.message === "string"
    ? sanitizeDetail(data.error.message, secrets)
    : undefined;
}

/**
 * Log detail for a failed CLI call: its stderr first, else the message in its JSON
 * error envelope (the CLI prints that envelope on stdout). Shared with answers.
 */
export function failureDetail(
  stderr: string,
  stdout: string,
  secrets: readonly string[] = [],
): string | undefined {
  const fromStderr = sanitizeDetail(stderr, secrets);
  if (fromStderr) return fromStderr;
  try {
    return envelopeMessage(JSON.parse(stdout), secrets);
  } catch {
    return undefined;
  }
}

/** Exact values that must never reach the server log from a failed save. */
function logSecrets(input: NewCardInput, sessionId?: string): string[] {
  const secrets = [...(sessionId ? [sessionId] : []), input.title];
  if (input.details.trim()) {
    secrets.push(input.details);
    if (input.details.trim() !== input.details) secrets.push(input.details.trim());
  }
  return secrets;
}

/**
 * Runs one save-stage CLI call. A runner failure becomes a definite failure whose
 * detail is only the safe error code: spawn failures (the CLI cannot start) get the
 * "spawn" stage, other runner failures keep the call's stage.
 */
async function runCreateCall(
  run: Runner,
  args: string[],
  stage: "chat lookup" | "item add",
  message: string,
  env?: Record<string, string>,
): Promise<RunResult> {
  try {
    return await run(args, undefined, env);
  } catch (error) {
    if (error instanceof CliError) {
      const spawn =
        error.code !== undefined && error.code !== "timeout" && error.code !== "canceled";
      throw new CreateFailedError(message, {
        detail: error.code,
        stage: spawn ? "spawn" : stage,
      });
    }
    throw error;
  }
}

/**
 * The CLI reported success but its reply could not be read, so the item may already exist.
 * Callers must not invite a blind retry.
 */
export class CreateUncertainError extends Error {}

const UNCERTAIN_MESSAGE = "The Orca CLI reply could not be read after the item was created.";

/** A usable item number: an explicit positive safe integer, nothing else. */
function itemNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Parses the stdout of `orca bot item add --json` like the other CLI parsers in this repo: a
 * success envelope (`ok:true` with a `result` object) carrying the new item's number, either
 * as `result.item.number` or `result.number`. An `ok:false` reply is a definite failure. Any
 * other unreadable reply after a zero exit is uncertain: the item may already have been made.
 */
export function parseCreatedNumber(stdout: string, secrets: readonly string[] = []): number {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new CreateUncertainError(UNCERTAIN_MESSAGE);
  }
  if (!isObject(data)) throw new CreateUncertainError(UNCERTAIN_MESSAGE);
  if (data.ok === false) {
    throw new CreateFailedError("The Orca CLI could not create the item.", {
      detail: envelopeMessage(data, secrets),
      stage: "item add",
      exitCode: 0,
    });
  }
  if (data.ok !== true || !isObject(data.result)) {
    throw new CreateUncertainError(UNCERTAIN_MESSAGE);
  }
  const item = isObject(data.result.item) ? data.result.item : null;
  const number = itemNumber(item?.number) ?? itemNumber(data.result.number);
  if (number === null) throw new CreateUncertainError(UNCERTAIN_MESSAGE);
  return number;
}

/**
 * Parses the stdout of `orca bot chats --bot <name> --json` and returns the owner home
 * chat's id. The reply is sorted by activity and can carry teammate homes, so when any
 * entry has a `homeOf` field the pick is the open entry with `homeOf: "owner"`; only a
 * reply with no `homeOf` field at all (older hosts) falls back to the first chat with
 * the home flag set. An `ok:false` reply is a definite failure carrying its message.
 */
export function parseBotHomeChatId(
  stdout: string,
  botName: string,
  secrets: readonly string[] = [],
): string {
  const fail = (detail?: string): never => {
    throw new CreateFailedError(`The Orca CLI could not find ${botName}'s home chat.`, {
      detail,
      stage: "chat lookup",
      exitCode: 0,
    });
  };
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return fail();
  }
  if (!isObject(data)) return fail();
  if (data.ok === false) return fail(envelopeMessage(data, secrets));
  const chats =
    data.ok === true && isObject(data.result) && Array.isArray(data.result.chats)
      ? data.result.chats
      : [];
  const usableId = (chat: unknown): chat is Raw =>
    isObject(chat) && typeof chat.id === "string" && chat.id.trim() !== "";
  const openChat = (chat: Raw): boolean => chat.closed !== true && chat.archived !== true;
  const hasHomeOf = chats.some((chat) => isObject(chat) && "homeOf" in chat);
  const picked = hasHomeOf
    ? chats.find((chat): chat is Raw => usableId(chat) && chat.homeOf === "owner" && openChat(chat))
    : chats.find((chat): chat is Raw => usableId(chat) && chat.home === true && openChat(chat));
  if (!picked || typeof picked.id !== "string") return fail();
  return picked.id;
}

/** Chief's home chat id from `orca bot chats --bot Chief --json`; see parseBotHomeChatId. */
export function parseChiefHomeChatId(stdout: string, secrets: readonly string[] = []): string {
  return parseBotHomeChatId(stdout, "Chief", secrets);
}

/**
 * Creates an item owned by Chief with `orca bot item add --for bot:Chief --json`. The title is
 * the item title, the details (when present) are the description, and done-means is fixed.
 * Errors stay plain to the browser: they never echo the title or details back.
 *
 * The CLI only accepts item writes from a bot's own chat, named by ORCA_AGENT_SESSION_ID in
 * the call's environment. The board has no bot session (under launchd it has none at all),
 * so the call names Chief's home chat, whose id is its session id.
 */
export async function createChiefItem(run: Runner, input: NewCardInput): Promise<number> {
  const lookupSecrets = logSecrets(input);
  const chats = await runCreateCall(
    run,
    ["bot", "chats", "--bot", "Chief", "--json"],
    "chat lookup",
    "The Orca CLI could not find Chief's home chat.",
  );
  if (chats.code !== 0) {
    throw new CreateFailedError("The Orca CLI could not find Chief's home chat.", {
      detail: failureDetail(chats.stderr, chats.stdout, lookupSecrets),
      stage: "chat lookup",
      exitCode: chats.code,
    });
  }
  const sessionId = parseChiefHomeChatId(chats.stdout, lookupSecrets);
  const secrets = logSecrets(input, sessionId);
  const args = ["bot", "item", "add", "--title", input.title];
  if (input.details.trim()) args.push("--description", input.details);
  args.push("--done-means", CHIEF_DONE_MEANS, "--for", "bot:Chief", "--json");
  const { stdout, stderr, code } = await runCreateCall(
    run,
    args,
    "item add",
    "The Orca CLI could not create the item.",
    { ORCA_AGENT_SESSION_ID: sessionId },
  );
  // A non-zero exit is a definite failure, whatever the reply says.
  if (code !== 0) {
    throw new CreateFailedError("The Orca CLI could not create the item.", {
      detail: failureDetail(stderr, stdout, secrets),
      stage: "item add",
      exitCode: code,
    });
  }
  return parseCreatedNumber(stdout, secrets);
}

/**
 * Reads the wake URL from its file at call time. A missing file or a blank file means no wake
 * URL (null). The URL itself is never logged or returned to the browser.
 */
export async function readWakeUrl(path: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  const url = text.trim();
  return url ? url : null;
}

/**
 * POSTs the wake JSON to the wake URL. Returns true only on a 2xx reply within the timeout.
 * Every failure is a quiet false: the item was still saved, and no error text (which could
 * carry the URL) leaves this function.
 */
export async function wakeChief(options: {
  url: string;
  number: number;
  title: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<boolean> {
  const { url, number, title, timeoutMs = WAKE_TIMEOUT_MS, fetchFn = fetch } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bot: "Chief", number, title }),
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** True for loopback addresses: 127.x.x.x, ::1, and the IPv4-mapped form of those. */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const ip = address.toLowerCase().replace(/^::ffff:/, "");
  if (ip === "::1" || ip === "localhost") return true;
  const parts = ip.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((p) => /^\d+$/.test(p));
}
