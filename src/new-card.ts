import { readFile } from "node:fs/promises";
import type { Runner } from "./orca";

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

/**
 * The CLI definitely did not create the item (non-zero exit, or an `ok:false` reply).
 * `detail` is the CLI's own error text, trimmed and capped for the server log; it is
 * never sent to the browser.
 */
export class CreateFailedError extends Error {
  readonly detail?: string;

  constructor(message: string, detail?: string) {
    super(message);
    this.detail = detail;
  }
}

/** Longest CLI error text kept for the server log. */
const DETAIL_LIMIT = 500;

function cappedDetail(text: string): string | undefined {
  const trimmed = text.trim().slice(0, DETAIL_LIMIT).trimEnd();
  return trimmed || undefined;
}

/** The message from a CLI `ok:false` envelope, when the reply carries one. */
function envelopeMessage(data: unknown): string | undefined {
  if (!isObject(data) || data.ok !== false || !isObject(data.error)) return undefined;
  return typeof data.error.message === "string" ? cappedDetail(data.error.message) : undefined;
}

/**
 * Log detail for a failed CLI call: its stderr first, else the message in its JSON
 * error envelope (the CLI prints that envelope on stdout).
 */
function failureDetail(stderr: string, stdout: string): string | undefined {
  const fromStderr = cappedDetail(stderr);
  if (fromStderr) return fromStderr;
  try {
    return envelopeMessage(JSON.parse(stdout));
  } catch {
    return undefined;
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
export function parseCreatedNumber(stdout: string): number {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new CreateUncertainError(UNCERTAIN_MESSAGE);
  }
  if (!isObject(data)) throw new CreateUncertainError(UNCERTAIN_MESSAGE);
  if (data.ok === false) {
    throw new CreateFailedError("The Orca CLI could not create the item.", envelopeMessage(data));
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
 * Parses the stdout of `orca bot chats --bot Chief --json` and returns the home chat's id.
 * An `ok:false` reply is a definite failure and carries the CLI's message as detail.
 */
export function parseChiefHomeChatId(stdout: string): string {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new CreateFailedError("The Orca CLI could not find Chief's home chat.");
  }
  if (!isObject(data)) {
    throw new CreateFailedError("The Orca CLI could not find Chief's home chat.");
  }
  if (data.ok === false) {
    throw new CreateFailedError(
      "The Orca CLI could not find Chief's home chat.",
      envelopeMessage(data),
    );
  }
  const chats =
    data.ok === true && isObject(data.result) && Array.isArray(data.result.chats)
      ? data.result.chats
      : [];
  const home = chats.find(
    (chat): chat is Raw =>
      isObject(chat) && chat.home === true && typeof chat.id === "string" && chat.id.trim() !== "",
  );
  if (!home || typeof home.id !== "string") {
    throw new CreateFailedError("The Orca CLI could not find Chief's home chat.");
  }
  return home.id;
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
  const chats = await run(["bot", "chats", "--bot", "Chief", "--json"]);
  if (chats.code !== 0) {
    throw new CreateFailedError(
      "The Orca CLI could not find Chief's home chat.",
      failureDetail(chats.stderr, chats.stdout),
    );
  }
  const sessionId = parseChiefHomeChatId(chats.stdout);
  const args = ["bot", "item", "add", "--title", input.title];
  if (input.details.trim()) args.push("--description", input.details);
  args.push("--done-means", CHIEF_DONE_MEANS, "--for", "bot:Chief", "--json");
  const { stdout, stderr, code } = await run(args, undefined, {
    ORCA_AGENT_SESSION_ID: sessionId,
  });
  // A non-zero exit is a definite failure, whatever the reply says.
  if (code !== 0) {
    throw new CreateFailedError(
      "The Orca CLI could not create the item.",
      failureDetail(stderr, stdout),
    );
  }
  return parseCreatedNumber(stdout);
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
