import {
  type BotMessage,
  type MessageItemRef,
  ParseError,
  parseBotList,
  sortBotMessages,
  validTime,
} from "./board";
import type { Runner } from "./orca";

/**
 * A CLI failure while reading recent messages. `stage` and `code` are short safe names for
 * the log; the message never carries CLI text or message content, so nothing raw can reach
 * the client or the log through it.
 */
export class MessagesFetchError extends Error {
  readonly stage: "inbox";
  readonly code: string;

  constructor(code: string) {
    super("Could not load messages.");
    this.stage = "inbox";
    this.code = code;
  }
}

/** Default budget for one inbox read. */
export const MESSAGES_DEADLINE_MS = 10_000;

/** How many recent messages one inbox read asks the CLI for. */
export const MESSAGES_LIMIT = 100;

/** Anchor for the messages fixture's timestamps: the newest message reads as this long ago. */
const NEWEST_AGE_MS = 4 * 60_000;

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const refNumber = (value: unknown): number | null => {
  const n = num(value);
  return n !== null && Number.isSafeInteger(n) && n > 0 ? n : null;
};

/** A message time: an ISO string in the full rows, or a plain ms number when a row carries one. */
function timeOf(raw: Raw): number | null {
  for (const key of ["created_at", "delivered_at", "createdAt", "at"]) {
    const value = raw[key];
    if (typeof value === "string") {
      const ms = validTime(Date.parse(value));
      if (ms !== null) return ms;
    }
  }
  for (const key of ["createdAt", "at", "created_at", "delivered_at"]) {
    const ms = validTime(raw[key]);
    if (ms !== null) return ms;
  }
  return null;
}

/**
 * One row's payload as an object. The payload is a JSON string in the full rows and an
 * object in the concise rows; anything else reads as no payload.
 */
function payloadOf(payload: unknown): Raw | null {
  let data: unknown = payload;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  return isObject(data) ? data : null;
}

/**
 * The structured item references in one row's payload. Anything missing, or item
 * references of no usable shape, read as none. The owning bot comes from
 * `itemOwner.name`.
 */
function itemRefsOf(data: Raw | null): MessageItemRef[] {
  if (!data || !Array.isArray(data.botItems)) return [];
  const owner = isObject(data.itemOwner) ? str(data.itemOwner.name) : null;
  const refs: MessageItemRef[] = [];
  for (const raw of data.botItems) {
    if (!isObject(raw)) continue;
    const uid = str(raw.uid) ?? str(raw.id);
    const number = refNumber(raw.number);
    if (uid !== null || number !== null) refs.push({ uid, owner, number });
  }
  return refs;
}

/**
 * The sender bot name the payload itself carries: `botAnswer.from` on an answer and
 * `botRequest.from` on a handoff or question both name the sending bot. No payload
 * field names the recipient, so none is read for that side here.
 */
function payloadSenderName(data: Raw | null): string | null {
  if (!data) return null;
  for (const key of ["botAnswer", "botRequest"] as const) {
    const named = isObject(data[key]) ? str((data[key] as Raw).from) : null;
    if (named) return named;
  }
  return null;
}

/** One raw inbox row as a board message, or null when it has no usable id. */
function normalizeMessage(raw: unknown): BotMessage | null {
  if (!isObject(raw)) return null;
  const id = str(raw.id);
  if (!id) return null;
  const payload = payloadOf(raw.payload);
  const fromName = payloadSenderName(payload);
  return {
    id,
    from: str(raw.from) ?? str(raw.from_handle) ?? "Unknown",
    to: str(raw.to) ?? str(raw.to_handle),
    ...(fromName ? { fromName } : {}),
    subject: str(raw.subject) ?? "",
    body: typeof raw.body === "string" ? raw.body : "",
    at: timeOf(raw),
    type: str(raw.type),
    itemRefs: itemRefsOf(payload),
  };
}

/** The bare session id inside an `orca_session_id:<uuid>` handle, or null for any other handle. */
function sessionIdOf(handle: string | null): string | null {
  if (!handle?.startsWith("orca_session_id:")) return null;
  const id = handle.slice("orca_session_id:".length).trim();
  return id === "" ? null : id;
}

/** Chat ids in one `bot chats --bot <name> --json` reply, or null when the reply is malformed. */
function chatIdsOf(stdout: string): string[] | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (
    !isObject(data) ||
    data.ok !== true ||
    !isObject(data.result) ||
    !Array.isArray(data.result.chats)
  ) {
    return null;
  }
  return data.result.chats.flatMap((chat) => {
    const id = isObject(chat) ? str(chat.id) : null;
    return id ? [id] : [];
  });
}

/** How long chat names are kept before they are read again. */
const CHAT_NAMES_MS = 10 * 60_000;

/** Chat names from the last read where every bot answered. */
export interface ChatNameCache {
  readAt: number;
  /** Bot name by chat id, or null for a chat that read found no bot for. */
  names: Map<string, string | null>;
}

export function createChatNameCache(): ChatNameCache {
  return { readAt: 0, names: new Map() };
}

/**
 * Names the session handles in `messages` by bot, best effort. Real inbox handles are
 * session ids, so a name needs the bot whose chat list holds that session: this lists
 * the bots, then reads each bot's chats (`orca bot chats --bot <name> --json`, the
 * same read the board's writes use to find a home chat), and fills `fromName` /
 * `toName` where a chat id matches. A name the payload already gave wins. Rows with
 * no session handle skip every extra read, and any failure — a bot that cannot be
 * listed, one bot's chats failing, a malformed reply — leaves the messages exactly
 * as read: naming never fails, delays past the caller's deadline, or changes a
 * message the inbox read itself produced. With a `cache`, the reads are skipped while
 * it is under 10 minutes old and covers every chat in `messages`. Only a read where
 * every bot answered fills it, so a failed read is tried again on the next call.
 */
export async function resolveMessageChatNames(
  run: Runner,
  messages: readonly BotMessage[],
  signal?: AbortSignal,
  cache: ChatNameCache = createChatNameCache(),
): Promise<BotMessage[]> {
  const wanted = new Set<string>();
  for (const message of messages) {
    for (const handle of [message.from, message.to]) {
      const id = sessionIdOf(handle);
      if (id) wanted.add(id);
    }
  }
  if (!wanted.size) return [...messages];
  const fresh = Date.now() - cache.readAt < CHAT_NAMES_MS;
  if (!fresh || [...wanted].some((id) => !cache.names.has(id))) {
    const read = await readChatNames(run, wanted, signal);
    if (read.complete) {
      cache.readAt = Date.now();
      cache.names = read.names;
    } else {
      return withChatNames(messages, new Map([...cache.names, ...read.names]));
    }
  }
  return withChatNames(messages, cache.names);
}

/** Reads every bot's chats. `complete` is false when any part of the read failed. */
async function readChatNames(
  run: Runner,
  wanted: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<{ names: Map<string, string | null>; complete: boolean }> {
  const names = new Map<string, string | null>();
  let bots: string[];
  try {
    const listed = await run(["bot", "list", "--json"], signal);
    if (listed.code !== 0) return { names, complete: false };
    bots = parseBotList(listed.stdout);
  } catch {
    return { names, complete: false };
  }
  const settled = await Promise.allSettled(
    bots.map(async (bot) => {
      const chats = await run(["bot", "chats", "--bot", bot, "--json"], signal);
      return { bot, ids: chats.code === 0 ? chatIdsOf(chats.stdout) : null };
    }),
  );
  let complete = true;
  for (const entry of settled) {
    if (entry.status !== "fulfilled" || entry.value.ids === null) {
      complete = false;
      continue;
    }
    for (const id of entry.value.ids) if (!names.has(id)) names.set(id, entry.value.bot);
  }
  if (complete) for (const id of wanted) if (!names.has(id)) names.set(id, null);
  return { names, complete };
}

function withChatNames(
  messages: readonly BotMessage[],
  names: ReadonlyMap<string, string | null>,
): BotMessage[] {
  return messages.map((message) => {
    const fromId = sessionIdOf(message.from);
    const toId = sessionIdOf(message.to);
    const fromName = message.fromName ?? (fromId ? names.get(fromId) : undefined);
    const toName = message.toName ?? (toId ? names.get(toId) : undefined);
    if (!fromName && !toName) return message;
    return {
      ...message,
      ...(fromName ? { fromName } : {}),
      ...(toName ? { toName } : {}),
    };
  });
}

/**
 * Parses the stdout of `orca orchestration inbox --json --full`. Both the full rows
 * (`from_handle`, `to_handle`, ISO `created_at`, whole body, string payload) and the
 * concise rows (`from`, optional `to`, 200-character preview body, object payload, no
 * time) read through this one path. The result is newest first; rows with no usable time
 * go last. Throws ParseError on bad JSON, a malformed reply, or a CLI error; the error
 * text is always a fixed sentence, never CLI text.
 */
export function parseInbox(stdout: string): BotMessage[] {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new ParseError("The Orca CLI returned output that is not JSON.");
  }
  if (!isObject(data)) throw new ParseError("The Orca CLI returned an unexpected shape.");
  if (data.ok === false) {
    throw new ParseError("The Orca CLI could not list messages.");
  }
  if (data.ok !== true || !isObject(data.result) || !Array.isArray(data.result.messages)) {
    throw new ParseError("The Orca CLI returned a reply without messages.");
  }
  const messages = data.result.messages.flatMap((raw) => {
    const message = normalizeMessage(raw);
    return message ? [message] : [];
  });
  return sortBotMessages(messages);
}

/**
 * Reads the messages fixture: one `orca orchestration inbox --json --full` reply as a JSON
 * file. Times shift so the newest message is a few minutes before `now` with every gap
 * kept, which keeps the 24-hour badge window meaningful; messages with no usable time
 * stay as they are.
 */
export function readMessagesFixture(text: string, now: number): BotMessage[] {
  const messages = parseInbox(text);
  const times = messages.flatMap((message) => (message.at === null ? [] : [message.at]));
  if (!times.length) return messages;
  const shift = now - NEWEST_AGE_MS - Math.max(...times);
  return messages.map((message) =>
    message.at === null ? message : { ...message, at: message.at + shift },
  );
}

/** The spawn errno when it is a short plain token, else a fixed name. */
function safeCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]+$/.test(code) && code.length <= 20
    ? code
    : "unavailable";
}

/**
 * Reads recent messages with the read-only `orca orchestration inbox --json --full
 * --limit 100` command. `--full` is what carries the send time, the whole body, and the
 * payload; the concise view previews each body at 200 characters and has no time. The
 * handles that come back are session ids, so the read then names them by bot on a
 * best-effort basis (see resolveMessageChatNames) inside the same deadline; a naming
 * failure never fails the read. An inbox failure throws MessagesFetchError with a safe
 * stage and code only.
 */
export async function fetchRecentMessages(
  run: Runner,
  {
    deadlineMs = MESSAGES_DEADLINE_MS,
    chatNames,
  }: { deadlineMs?: number; chatNames?: ChatNameCache } = {},
): Promise<BotMessage[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    let out: Awaited<ReturnType<Runner>>;
    try {
      out = await run(
        ["orchestration", "inbox", "--json", "--full", "--limit", String(MESSAGES_LIMIT)],
        controller.signal,
      );
    } catch (error) {
      throw new MessagesFetchError(controller.signal.aborted ? "timeout" : safeCode(error));
    }
    if (out.code !== 0) {
      // The CLI prints its JSON error on stdout even when it exits non-zero; nothing is
      // read from it here, so a failure stays a plain sanitized failure.
      throw new MessagesFetchError("cli_failed");
    }
    let messages: BotMessage[];
    try {
      messages = parseInbox(out.stdout);
    } catch {
      throw new MessagesFetchError(controller.signal.aborted ? "timeout" : "bad_reply");
    }
    try {
      return await resolveMessageChatNames(run, messages, controller.signal, chatNames);
    } catch {
      // Naming is best effort only: the inbox read already succeeded, so its
      // messages stand unnamed rather than failing over a display label.
      return messages;
    }
  } finally {
    clearTimeout(timer);
  }
}
