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

/** Body of POST /api/items. */
export type NewCardResponse =
  { ok: true; number: number; title: string; woken: boolean } | { ok: false; error: string };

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

function itemNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return n > 0 ? n : null;
  }
  return null;
}

/**
 * Parses the stdout of `orca bot item add --json` and returns the new item's number from the
 * JSON reply (its `result`, or the item inside it). Throws when the reply has no usable number.
 */
export function parseCreatedNumber(stdout: string): number {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error("The Orca CLI returned output that is not JSON.");
  }
  if (!isObject(data)) throw new Error("The Orca CLI returned an unexpected shape.");
  const result = isObject(data.result) ? data.result : data;
  const item = isObject(result.item) ? result.item : result;
  const number =
    itemNumber(item.number) ??
    itemNumber(result.number) ??
    itemNumber(item.id) ??
    itemNumber(data.number);
  if (number === null) {
    throw new Error("The Orca CLI reply did not include the new item number.");
  }
  return number;
}

/**
 * Creates an item owned by Chief with `orca bot item add --for bot:Chief --json`. The title is
 * the item title, the details (when present) are the description, and done-means is fixed.
 * Errors stay plain: they never echo the title or details back.
 */
export async function createChiefItem(run: Runner, input: NewCardInput): Promise<number> {
  const args = ["bot", "item", "add", "--title", input.title];
  if (input.details.trim()) args.push("--description", input.details);
  args.push("--done-means", CHIEF_DONE_MEANS, "--for", "bot:Chief", "--json");
  const { stdout, code } = await run(args);
  if (code !== 0) throw new Error("The Orca CLI could not create the item.");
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
