import {
  COLUMNS,
  normalizeItem,
  ParseError,
  type PendingQuestion,
  parsePendingQuestion,
  type Status,
  validTime,
} from "./board";

/** Item uids are lowercase UUIDs from the CLI (fixtures use `itm_101`). A leading letter or digit keeps a uid from reading as a flag. */
const UID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const isValidUid = (uid: string): boolean => UID.test(uid);

export interface DetailPr {
  number: number;
  url: string;
  state: string | null;
  title: string | null;
}

/** A link that is not a PR, such as a dispatch or an automation. `url` is set only for http(s). */
export interface DetailLink {
  kind: string;
  label: string;
  state: string | null;
  url: string | null;
}

export type HistoryKind =
  "created" | "comment" | "status" | "linked" | "reassigned" | "edited" | "wait_ended" | "other";

/** One event in an item's history. All text is plain text; render it as text, never as HTML. */
export interface HistoryEntry {
  id: string;
  kind: HistoryKind;
  author: string;
  authorKind: "bot" | "you" | "orca" | "unknown";
  at: number;
  text: string;
}

export interface ItemDetail {
  id: string;
  title: string;
  status: Status;
  /** The board column title for `status`, or "Canceled". */
  statusLabel: string;
  /** The owning bot's own number for the item, or null when the CLI gives none. */
  number: number | null;
  owner: string;
  /** Set only when someone other than the owner holds the item. */
  assignee: string | null;
  changedAt: number | null;
  doneMeans: string | null;
  description: string | null;
  /** The bot's pending question on a Needs-you item, or null when none is waiting. */
  question: PendingQuestion | null;
  /** The item's version from the detail reply, for a version-checked answer write. */
  version: number | null;
  prs: DetailPr[];
  links: DetailLink[];
  /** Oldest first. */
  history: HistoryEntry[];
}

/** Body of GET /api/items/:uid. */
export type ItemDetailResponse = { ok: true; item: ItemDetail } | { ok: false; error: string };

/** The CLI said the item does not exist. */
export class ItemNotFoundError extends ParseError {}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** A usable item version: a positive safe integer, nothing else. */
const itemVersion = (value: unknown): number | null => {
  const n = num(value);
  return n !== null && Number.isSafeInteger(n) && n > 0 ? n : null;
};

const isHttp = (url: string | null): url is string => url !== null && /^https?:\/\//i.test(url);

/** Column title for a raw status word, falling back to the word itself. */
function statusLabel(value: unknown): string {
  const s = str(value)?.toLowerCase().replaceAll("-", "_");
  if (!s) return "Unknown";
  if (s === "canceled" || s === "cancelled") return "Canceled";
  return COLUMNS.find((column) => column.key === s)?.title ?? s;
}

function toPr(raw: unknown): DetailPr | null {
  if (!isObject(raw)) return null;
  const url = str(raw.url);
  if (!isHttp(url)) return null;
  return { number: num(raw.number) ?? 0, url, state: str(raw.state), title: str(raw.title) };
}

function readLinks(raw: unknown): { prs: DetailPr[]; links: DetailLink[] } {
  const prs: DetailPr[] = [];
  const links: DetailLink[] = [];
  const addPr = (pr: DetailPr | null) => {
    if (pr && !prs.some((p) => p.url === pr.url)) prs.push(pr);
  };
  if (!Array.isArray(raw)) return { prs, links };
  for (const link of raw) {
    if (!isObject(link)) continue;
    const kind = str(link.kind) ?? "link";
    if (kind === "pr") {
      addPr(toPr(link.pr));
      continue;
    }
    addPr(toPr(link.pr));
    const state =
      str(link.state) ??
      (typeof link.active === "boolean" ? (link.active ? "active" : "paused") : null);
    const url = str(link.url);
    links.push({
      kind,
      label: str(link.title) ?? str(link.name) ?? str(link.ref) ?? kind,
      state,
      url: isHttp(url) ? url : null,
    });
  }
  return { prs, links };
}

const personName = (raw: unknown, botNames: Map<string, string>): string | null => {
  if (!isObject(raw)) return null;
  if (raw.kind === "owner") return "You";
  return str(raw.name) ?? (str(raw.botId) && botNames.get(raw.botId as string)) ?? null;
};

/** Bot ids mapped to names, from every place the reply names a bot. */
function collectBotNames(item: Raw, events: unknown[]): Map<string, string> {
  const names = new Map<string, string>();
  const add = (raw: unknown) => {
    if (!isObject(raw)) return;
    const id = str(raw.botId);
    const name = str(raw.name);
    if (id && name && !names.has(id)) names.set(id, name);
  };
  add(item.owner);
  add(item.assignee);
  for (const event of events) {
    if (!isObject(event) || !isObject(event.data)) continue;
    add(event.data.from);
    add(event.data.to);
  }
  return names;
}

function author(
  actor: unknown,
  botNames: Map<string, string>,
): Pick<HistoryEntry, "author" | "authorKind"> {
  if (!isObject(actor)) return { author: "Unknown", authorKind: "unknown" };
  switch (actor.kind) {
    case "owner":
      return { author: "You", authorKind: "you" };
    case "orca":
      return { author: "Orca", authorKind: "orca" };
    case "bot": {
      const id = str(actor.botId);
      return { author: (id && botNames.get(id)) || str(actor.name) || "Bot", authorKind: "bot" };
    }
    default:
      return { author: "Unknown", authorKind: "unknown" };
  }
}

const withNote = (text: string, note: unknown) => {
  const n = str(note);
  return n ? `${text}: ${n}` : text;
};

/** "doneMeans" -> "done means". */
const fieldWords = (name: string) => name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

function questionLines(ask: unknown): string[] {
  if (!isObject(ask) || !Array.isArray(ask.questions)) return [];
  return ask.questions.flatMap((q) => {
    if (!isObject(q)) return [];
    const prompt = str(q.prompt);
    if (!prompt) return [];
    const options = Array.isArray(q.options)
      ? q.options.flatMap((o) => (isObject(o) && str(o.label) ? [o.label as string] : []))
      : [];
    return [options.length ? `${prompt} (${options.join(" / ")})` : prompt];
  });
}

function describeEvent(
  kind: string,
  data: Raw,
  botNames: Map<string, string>,
): Pick<HistoryEntry, "kind" | "text"> {
  switch (kind) {
    case "made":
      return { kind: "created", text: `Created in ${statusLabel(data.status)}.` };
    case "commented": {
      const parts = [str(data.text) ?? "", ...questionLines(data.ask)];
      if (Array.isArray(data.images) && data.images.length) {
        const n = data.images.length;
        parts.push(`(${n} ${n === 1 ? "image" : "images"})`);
      }
      return { kind: "comment", text: parts.filter(Boolean).join("\n\n") };
    }
    case "status":
      return {
        kind: "status",
        text: withNote(`${statusLabel(data.from)} → ${statusLabel(data.to)}`, data.note),
      };
    case "linked": {
      const refs = Array.isArray(data.links) ? data.links.filter((l) => str(l)) : [];
      return { kind: "linked", text: refs.length ? `Linked ${refs.join(", ")}` : "Linked" };
    }
    case "reassigned": {
      const from = personName(data.from, botNames) ?? "someone";
      const to = personName(data.to, botNames) ?? "someone";
      return { kind: "reassigned", text: withNote(`Reassigned from ${from} to ${to}`, data.note) };
    }
    case "edited": {
      const fields = isObject(data.fields) ? Object.keys(data.fields).map(fieldWords) : [];
      return { kind: "edited", text: fields.length ? `Edited ${fields.join(", ")}` : "Edited" };
    }
    case "wait_ended": {
      const name = str(data.name);
      return { kind: "wait_ended", text: name ? `Wait ended: ${name}` : "Wait ended" };
    }
    default:
      return { kind: "other", text: kind };
  }
}

/** Turns raw events into history, oldest first. Events without a kind or a valid time are dropped. */
function readHistory(events: unknown[], botNames: Map<string, string>): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  events.forEach((event, index) => {
    if (!isObject(event)) return;
    const kind = str(event.kind);
    const at = validTime(event.at);
    if (!kind || at === null) return;
    const data = isObject(event.data) ? event.data : {};
    entries.push({
      id: str(event.id) ?? `event-${index}`,
      ...describeEvent(kind, data, botNames),
      ...author(event.actor, botNames),
      at,
    });
  });
  // Array.prototype.sort is stable, so events that share a time keep the CLI's order.
  return entries.sort((a, b) => a.at - b.at);
}

/**
 * Parses the stdout of `orca bot item show --id <uid> --json`. Throws ParseError on bad JSON, a
 * malformed reply, or a CLI error, and ItemNotFoundError when the CLI says the item is missing.
 */
export function parseItemDetail(stdout: string): ItemDetail {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new ParseError("The Orca CLI returned output that is not JSON.");
  }
  if (!isObject(data)) throw new ParseError("The Orca CLI returned an unexpected shape.");
  if (data.ok === false) {
    const error = isObject(data.error) ? data.error : {};
    const message = str(error.message) ?? "The Orca CLI could not show the item.";
    throw error.code === "not_found" ? new ItemNotFoundError(message) : new ParseError(message);
  }
  if (data.ok !== true || !isObject(data.result)) {
    throw new ParseError("The Orca CLI returned a reply without a result.");
  }
  const { item: rawItem, events: rawEvents = [] } = data.result;
  if (!isObject(rawItem)) throw new ParseError("The Orca CLI returned a reply without an item.");
  if (!Array.isArray(rawEvents))
    throw new ParseError("The Orca CLI returned an invalid event list.");
  const item = normalizeItem(rawItem);
  if (!item) throw new ParseError("The Orca CLI returned an item without an id or a known status.");
  const botNames = collectBotNames(rawItem, rawEvents);
  return {
    id: item.id,
    title: item.title,
    status: item.status,
    statusLabel: statusLabel(item.status),
    number: item.number,
    owner: item.owner,
    assignee: item.assignee,
    changedAt: item.changedAt || null,
    doneMeans: item.doneMeans,
    description: str(rawItem.description),
    question: parsePendingQuestion(rawItem.question),
    version: itemVersion(rawItem.version),
    ...readLinks(rawItem.links),
    history: readHistory(rawEvents, botNames),
  };
}

/**
 * Reads one item from the details fixture: a JSON object of `orca bot item show --json` replies
 * keyed by uid. When `changedAt` is given (the card's shifted time on the board), every time
 * moves by the same amount so the details match the card.
 */
export function readDetailFixture(text: string, uid: string, changedAt: number | null): ItemDetail {
  let replies: unknown;
  try {
    replies = JSON.parse(text);
  } catch {
    throw new ParseError("The details fixture is not JSON.");
  }
  if (!isObject(replies))
    throw new ParseError("The details fixture must be an object keyed by uid.");
  if (!Object.hasOwn(replies, uid))
    throw new ItemNotFoundError(`No item ${uid} in the details fixture.`);
  const detail = parseItemDetail(JSON.stringify(replies[uid]));
  if (changedAt === null || detail.changedAt === null) return detail;
  const shift = changedAt - detail.changedAt;
  return {
    ...detail,
    changedAt,
    history: detail.history.map((entry) => ({ ...entry, at: entry.at + shift })),
  };
}
