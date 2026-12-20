import { readFile } from "node:fs/promises";
import { parseBotList } from "./board";
import { CliError, type Runner, type RunResult } from "./orca";

/** The bot a new card goes to when the save names no bot: Chief, as before. */
export const DEFAULT_BOT = "Chief";

/** What done means for a card Seth adds by hand: Chief picks it up and links the real work. */
export const CHIEF_DONE_MEANS = "Chief routes it and links the work";

/** Longest client idempotency key the save endpoint accepts. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/** How long the wake request may take before the card counts as saved but not woken. */
export const WAKE_TIMEOUT_MS = 3_000;

export interface NewCardInput {
  title: string;
  details: string;
  /** The bot the card is for, as stored after any check: Chief when the save named none. */
  bot: string;
  /** True when the save named a bot, so the name is checked against the known bots first. */
  botExplicit: boolean;
  /**
   * Done-means as entered, trimmed at both ends. Absent, null, or whitespace-only keeps
   * the default text; an explicitly empty string stores empty, for a form that leaves
   * Done means for the bot to write when it breaks the card down.
   */
  doneMeans: string;
  /** The client's key for this one save attempt, or null for a save with no retry key. */
  idempotencyKey: string | null;
}

/**
 * Body of POST /api/items. `bot` is the actual recipient bot name as stored, so the client
 * can show who got the card without guessing. `code:"uncertain"` marks a save that may
 * already have happened.
 */
export type NewCardResponse =
  | {
      ok: true;
      number: number;
      title: string;
      woken: boolean;
      bot: string;
      /**
       * Present only when the save carried files: how many landed on the new item and
       * which named files failed. The card saved either way, and the wake (when one
       * fired) went out once, after every file had been attempted.
       */
      attachments?: { saved: number; failures: { filename: string; error: string }[] };
    }
  | { ok: false; error: string; code?: "uncertain" };

export class NewCardValidationError extends Error {}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads the request body. Trimming rule, for every text field that is trimmed: the ends are
 * trimmed and the inside is kept as typed, the same rule the title has always had. The title
 * is required once trimmed; details are optional markdown and stay as typed, untrimmed.
 * `bot` is optional: absent, null, or empty after trimming means Chief, and the name is not
 * flagged as chosen, so a default save runs exactly as it did before. A named bot is flagged
 * chosen and checked against the known bots before anything is created. `doneMeans` is
 * trimmed at both ends. Absent, null, or whitespace-only means the default text,
 * `CHIEF_DONE_MEANS`, whichever bot the card is for, exactly as saves have always read it.
 * An explicitly empty string is the one exception: it stores empty Done means, so a form
 * that sends it (the board's New card form does) leaves the text to the bot. `idempotencyKey` is the
 * client's key for one save attempt: absent, null, or empty after trimming means no key.
 */
export function parseNewCardInput(value: unknown): NewCardInput {
  if (!isObject(value)) throw new NewCardValidationError("Send the title and details as JSON.");
  const title = typeof value.title === "string" ? value.title.trim() : "";
  if (!title) throw new NewCardValidationError("A title is required.");
  const details = value.details ?? "";
  if (typeof details !== "string") {
    throw new NewCardValidationError("Details must be text.");
  }
  let bot = DEFAULT_BOT;
  let botExplicit = false;
  if (value.bot !== undefined && value.bot !== null) {
    if (typeof value.bot !== "string") {
      throw new NewCardValidationError("The bot must be text.");
    }
    const named = value.bot.trim();
    if (named) {
      bot = named;
      botExplicit = true;
    }
  }
  let doneMeans = CHIEF_DONE_MEANS;
  if (value.doneMeans !== undefined && value.doneMeans !== null) {
    if (typeof value.doneMeans !== "string") {
      throw new NewCardValidationError("Done means must be text.");
    }
    // Untouched text is trimmed and kept. An exactly empty string was sent on purpose:
    // it stores empty, while whitespace-only keeps the default above, as it always has.
    if (value.doneMeans === "") doneMeans = "";
    else {
      const entered = value.doneMeans.trim();
      if (entered) doneMeans = entered;
    }
  }
  let idempotencyKey: string | null = null;
  if (value.idempotencyKey !== undefined && value.idempotencyKey !== null) {
    if (typeof value.idempotencyKey !== "string") {
      throw new NewCardValidationError("The save key must be text.");
    }
    const key = value.idempotencyKey.trim();
    if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new NewCardValidationError("That save key is too long.");
    }
    idempotencyKey = key === "" ? null : key;
  }
  return { title, details, bot, botExplicit, doneMeans, idempotencyKey };
}

/** Which step of a save failed, for the server log line. */
export type CreateStage = "bot list" | "chat lookup" | "item add" | "spawn";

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
  if (input.doneMeans.trim() && input.doneMeans !== CHIEF_DONE_MEANS) {
    secrets.push(input.doneMeans);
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
  stage: CreateStage,
  message: string,
  env?: Record<string, string>,
): Promise<RunResult> {
  try {
    return await run(args, undefined, env);
  } catch (error) {
    if (error instanceof CliError) {
      // A write that times out after printing a success reply is uncertain, not
      // a definite failure: the item may already exist, so a retry under the
      // same save key must repeat this outcome instead of writing again. A
      // timeout with no success output (or a refusal reply) made nothing we
      // know of and stays a definite, retryable failure.
      if (error.code === "timeout" && stage === "item add" && indicatesSuccess(error.stdout)) {
        throw new CreateUncertainError(UNCERTAIN_MESSAGE);
      }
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

/**
 * Whether output collected before a CLI timeout shows a success reply: a JSON
 * envelope with `ok: true`. An `ok: false` refusal, partial text, or no output
 * at all is not success evidence.
 */
function indicatesSuccess(stdout: string | undefined): boolean {
  if (!stdout) return false;
  try {
    const data: unknown = JSON.parse(stdout);
    return isObject(data) && data.ok === true;
  } catch {
    return false;
  }
}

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

/** The created item uid shape, the same one detail replies validate (see isValidUid in detail.ts). */
const CREATED_UID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * The created item's uid from the same item-add reply parseCreatedNumber reads, or null
 * when the reply carries none in a known place (`result.item.uid`, a string `id`, then
 * the same at the result level). Best effort only: callers read the number first, so a
 * reply the number parse already accepted as a success may still yield no uid, and a
 * save with no files never needs one.
 */
export function parseCreatedUid(stdout: string): string | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObject(data) || data.ok !== true || !isObject(data.result)) return null;
  const result = data.result;
  const item = isObject(result.item) ? result.item : null;
  for (const candidate of [item?.uid, item?.id, result.uid, result.id]) {
    if (typeof candidate === "string" && CREATED_UID.test(candidate)) return candidate;
  }
  return null;
}

/** One created item: its number for the wake, and its uid when the reply carried one. */
export interface CreatedItem {
  number: number;
  uid: string | null;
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
 * The stored bot name for a requested name, or null when no known bot has that name. An exact
 * match wins; otherwise the first case-insensitive match is the stored name, so a save that
 * names `ATLAS` lands on the bot stored as `Atlas`.
 */
export function resolveBotName(knownBots: readonly string[], requested: string): string | null {
  if (knownBots.includes(requested)) return requested;
  const wanted = requested.toLowerCase();
  return knownBots.find((name) => name.toLowerCase() === wanted) ?? null;
}

/**
 * The known bot names from `orca bot list --json`, for checking a named bot before creating
 * anything. A failure here is a definite failure: no item follows a failed bot list.
 */
export async function listKnownBots(run: Runner, input: NewCardInput): Promise<string[]> {
  const secrets = logSecrets(input);
  const message = "The Orca CLI could not list the bots.";
  const listed = await runCreateCall(run, ["bot", "list", "--json"], "bot list", message);
  if (listed.code !== 0) {
    throw new CreateFailedError(message, {
      detail: failureDetail(listed.stderr, listed.stdout, secrets),
      stage: "bot list",
      exitCode: listed.code,
    });
  }
  try {
    return parseBotList(listed.stdout);
  } catch (error) {
    throw new CreateFailedError(message, {
      detail: sanitizeDetail(error instanceof Error ? error.message : "", secrets),
      stage: "bot list",
      exitCode: 0,
    });
  }
}

/**
 * Creates an item for the input's bot with `orca bot item add --for bot:<bot> --json`. The
 * title is the item title, the details (when present) are the description, and done-means is
 * the input's done-means text. Errors stay plain to the browser: they never echo the title,
 * details, or done-means back.
 *
 * The CLI only accepts item writes from a bot's own chat, named by ORCA_AGENT_SESSION_ID in
 * the call's environment. The board has no bot session (under launchd it has none at all),
 * so the call names the recipient bot's home chat, whose id is its session id. Running as
 * the recipient bot, with `--for` naming that same bot, is the shape Chief saves have always
 * used. It needs no call as Chief, so a card for another bot never involves Chief at all.
 */
export async function createItemForBotWithUid(
  run: Runner,
  input: NewCardInput,
): Promise<CreatedItem> {
  const bot = input.bot;
  const lookupSecrets = logSecrets(input);
  const chatsMessage = `The Orca CLI could not find ${bot}'s home chat.`;
  const chats = await runCreateCall(
    run,
    ["bot", "chats", "--bot", bot, "--json"],
    "chat lookup",
    chatsMessage,
  );
  if (chats.code !== 0) {
    throw new CreateFailedError(chatsMessage, {
      detail: failureDetail(chats.stderr, chats.stdout, lookupSecrets),
      stage: "chat lookup",
      exitCode: chats.code,
    });
  }
  const sessionId = parseBotHomeChatId(chats.stdout, bot, lookupSecrets);
  const secrets = logSecrets(input, sessionId);
  const args = ["bot", "item", "add", "--title", input.title];
  if (input.details.trim()) args.push("--description", input.details);
  args.push("--done-means", input.doneMeans, "--for", `bot:${bot}`, "--json");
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
  return { number: parseCreatedNumber(stdout, secrets), uid: parseCreatedUid(stdout) };
}

/** Creates an item for the input's bot and returns its number; see createItemForBotWithUid. */
export async function createItemForBot(run: Runner, input: NewCardInput): Promise<number> {
  return (await createItemForBotWithUid(run, input)).number;
}

/** Creates Chief's item with the default done-means, as saves did before a bot could be chosen. */
export async function createChiefItem(
  run: Runner,
  input: Pick<NewCardInput, "title" | "details">,
): Promise<number> {
  return createItemForBot(run, {
    title: input.title,
    details: input.details,
    bot: DEFAULT_BOT,
    botExplicit: false,
    doneMeans: CHIEF_DONE_MEANS,
    idempotencyKey: null,
  });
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
 * POSTs the wake JSON for one bot to the wake URL. Returns true only on a 2xx reply within
 * the timeout. Every failure is a quiet false: the item was still saved, and no error text
 * (which could carry the URL) leaves this function. The one wake file holds the one wake
 * address; the bot in the JSON says whose card it is, so a card for another bot sends its
 * one wake with that bot's name and no wake goes to Chief.
 */
export async function wakeBot(options: {
  url: string;
  bot: string;
  number: number;
  title: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<boolean> {
  const { url, bot, number, title, timeoutMs, fetchFn } = options;
  return postWakeJson({
    url,
    body: { bot, number, title },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(fetchFn !== undefined ? { fetchFn } : {}),
  });
}

/**
 * POSTs one board-change wake JSON to the wake URL. Same quiet-false rule as
 * wakeBot: true only on a 2xx reply within the timeout, and no error text
 * (which could carry the URL) leaves this function. The payload keeps the
 * wakeBot top level (`bot`, `number`, `title`) and adds the change under its
 * own key; see buildBoardChangeWake in board-change.ts. A missing wake file
 * is handled by the caller exactly as a save handles it: no URL, no wake, and
 * the request still counts.
 */
export async function wakeBoardChange(options: {
  url: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<boolean> {
  const { url, payload, timeoutMs, fetchFn } = options;
  return postWakeJson({
    url,
    body: payload,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(fetchFn !== undefined ? { fetchFn } : {}),
  });
}

/** The one wake POST: JSON in, a quiet boolean out. Shared by card wakes and board-change wakes. */
async function postWakeJson(options: {
  url: string;
  body: unknown;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<boolean> {
  const { url, body, timeoutMs = WAKE_TIMEOUT_MS, fetchFn = fetch } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** POSTs the wake JSON for Chief to the wake URL; see wakeBot. */
export async function wakeChief(options: {
  url: string;
  number: number;
  title: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<boolean> {
  return wakeBot({ ...options, bot: DEFAULT_BOT });
}

/** True for loopback addresses: 127.x.x.x, ::1, and the IPv4-mapped form of those. */
export function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const ip = address.toLowerCase().replace(/^::ffff:/, "");
  if (ip === "::1" || ip === "localhost") return true;
  const parts = ip.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((p) => /^\d+$/.test(p));
}
