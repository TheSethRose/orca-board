import {
  type BotMessage,
  type MessageItemRef,
  ParseError,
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
 * The structured item references in one row's payload. The payload is a JSON string in the
 * full rows and an object in the concise rows; anything else, or item references of no
 * usable shape, read as none. The owning bot comes from `itemOwner.name`.
 */
function itemRefsOf(payload: unknown): MessageItemRef[] {
  let data: unknown = payload;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return [];
    }
  }
  if (!isObject(data) || !Array.isArray(data.botItems)) return [];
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

/** One raw inbox row as a board message, or null when it has no usable id. */
function normalizeMessage(raw: unknown): BotMessage | null {
  if (!isObject(raw)) return null;
  const id = str(raw.id);
  if (!id) return null;
  return {
    id,
    from: str(raw.from) ?? str(raw.from_handle) ?? "Unknown",
    to: str(raw.to) ?? str(raw.to_handle),
    subject: str(raw.subject) ?? "",
    body: typeof raw.body === "string" ? raw.body : "",
    at: timeOf(raw),
    type: str(raw.type),
    itemRefs: itemRefsOf(raw.payload),
  };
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
 * payload; the concise view previews each body at 200 characters and has no time. A
 * failure throws MessagesFetchError with a safe stage and code only.
 */
export async function fetchRecentMessages(
  run: Runner,
  { deadlineMs = MESSAGES_DEADLINE_MS }: { deadlineMs?: number } = {},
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
    try {
      return parseInbox(out.stdout);
    } catch {
      throw new MessagesFetchError(controller.signal.aborted ? "timeout" : "bad_reply");
    }
  } finally {
    clearTimeout(timer);
  }
}
