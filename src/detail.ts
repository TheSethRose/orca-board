import {
  COLUMNS,
  type DependencyState,
  type Item,
  normalizeItem,
  ParseError,
  type PendingQuestion,
  parsePendingQuestions,
  resolveDependencyChain,
  type Status,
  summarizeWorkers,
  validTime,
  type WaitSummary,
  type WorkerSummary,
} from "./board";
import { LONG_HISTORY_ITEM_ID, longHistoryDetailReply } from "./fixture";
import type { Runner } from "./orca";

/** Item uids are lowercase UUIDs from the CLI (fixtures use `itm_101`). A leading letter or digit keeps a uid from reading as a flag. */
const UID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const isValidUid = (uid: string): boolean => UID.test(uid);

export interface DetailPr {
  number: number;
  url: string;
  state: string | null;
  title: string | null;
}

/**
 * A link that is not a PR, such as a dispatch or an automation. `url` is set only for http(s).
 * `automationId` is set only for an automation link whose id could be read, so its runs can load.
 */
export interface DetailLink {
  kind: string;
  label: string;
  state: string | null;
  url: string | null;
  automationId: string | null;
}

export type HistoryKind =
  "created" | "comment" | "status" | "linked" | "reassigned" | "edited" | "wait_ended" | "other";

/**
 * One file attached to a comment. `id` is `<event id>__<index>`, unique within the item.
 * `path` is the host attachment-store path the bytes live at; it stays server-side and is
 * stripped from detail replies (see publicItemDetail).
 */
export interface DetailAttachment {
  id: string;
  kind: "image" | "file";
  name: string;
  path?: string;
  /** MIME type from the file name's extension, or null when the extension is not known. */
  type: string | null;
  /** Stored size in bytes. The CLI reply carries it for images; null when it carries none. */
  bytes: number | null;
}

/** One event in an item's history. All text is plain text; render it as text, never as HTML. */
export interface HistoryEntry {
  id: string;
  kind: HistoryKind;
  author: string;
  authorKind: "bot" | "you" | "orca" | "unknown";
  at: number;
  text: string;
  /** Files attached to a comment, when the event carries any. Absent on every other entry. */
  attachments?: DetailAttachment[];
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
  /**
   * Why the item finished, from the detail item's `closeNote` field, when the
   * reply carries one. Optional so details built from a list payload (no
   * detail reply behind them) simply carry none.
   */
  closeNote?: string | null;
  doneMeans: string | null;
  description: string | null;
  /** The Depends on chain resolved against the full list, or against no list when read alone. */
  dependencies: DependencyState;
  /** The bot's pending questions on a Needs-you item, each kept separate, or none. */
  questions: PendingQuestion[];
  /** The item's active wait (note, start time, linked automations), or null when the reply carries none. */
  wait: WaitSummary | null;
  /** Workers linked to the item, each once by latest dispatch, or null when none link and self work does not apply. */
  workers: WorkerSummary[] | null;
  /** The item's version from the detail reply, for a version-checked answer write. */
  version: number | null;
  prs: DetailPr[];
  links: DetailLink[];
  /** Oldest first. */
  history: HistoryEntry[];
}

/**
 * Body of GET /api/items/:uid. On a paged reply (a `before` or `limit` query parameter was
 * sent) `hasMore` and `nextCursor` are present: `nextCursor` is the oldest event id in the
 * returned page while older events remain, and null once they do not. A reply with no query
 * parameters carries neither field and holds the full history, exactly as before paging.
 */
export type ItemDetailResponse =
  | { ok: true; item: ItemDetail; hasMore?: boolean; nextCursor?: string | null }
  | { ok: false; error: string };

/** Page size used when a paged reply sends no `limit`. */
export const HISTORY_PAGE_DEFAULT_SIZE = 20;

/** The largest page a paged reply can ask for. Bigger `limit` values clamp to this. */
export const HISTORY_PAGE_MAX_SIZE = 50;

/** A malformed history paging request. The message is a fixed sentence safe to show. */
export class HistoryPageError extends Error {}

/** One page of older history: entries oldest first, plus where the next older page starts. */
export interface HistoryPage {
  entries: HistoryEntry[];
  /** True while events older than this page remain. */
  hasMore: boolean;
  /** The oldest entry id in this page while `hasMore` is true, else null. Pass it as `before`. */
  nextCursor: string | null;
}

/** A parsed paging query for GET /api/items/:uid: older than `before`, at most `limit` entries. */
export interface HistoryPageQuery {
  /** Send older events than this event id, exclusive. Null means start from the newest. */
  before: string | null;
  limit: number;
  /** True when the caller sent a `before` or a `limit`, so the reply is one page, not the full history. */
  paging: boolean;
}

/**
 * Reads the paging query parameters. A missing `limit` takes the default size. A `limit` that
 * is not a positive whole number is refused with HistoryPageError; a larger one clamps to
 * HISTORY_PAGE_MAX_SIZE. A `before` that is empty or over 256 characters is refused here; a
 * well-formed `before` naming no event is refused by pageHistory, once the history is known.
 * The cursor is an event id, not a time, so it stays exact when fixture times shift and when
 * several events share one time.
 */
export function parseHistoryPageQuery(params: URLSearchParams): HistoryPageQuery {
  const beforeRaw = params.get("before");
  const limitRaw = params.get("limit");
  let before: string | null = null;
  if (beforeRaw !== null) {
    if (beforeRaw.trim() === "" || beforeRaw.length > 256) {
      throw new HistoryPageError("That history page link is not valid.");
    }
    before = beforeRaw;
  }
  let limit = HISTORY_PAGE_DEFAULT_SIZE;
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) {
      throw new HistoryPageError("That history page size is not valid.");
    }
    const asked = Number(limitRaw);
    if (asked < 1) {
      throw new HistoryPageError("That history page size is not valid.");
    }
    limit = Math.min(asked, HISTORY_PAGE_MAX_SIZE);
  }
  return { before, limit, paging: beforeRaw !== null || limitRaw !== null };
}

/**
 * Takes one page of older history from a full oldest-first list. The page holds the newest
 * `limit` entries older than `before` (the newest `limit` entries overall when `before` is
 * null), still oldest first. The cursor is exclusive: the entry it names is never in the page,
 * so two pages in a row never repeat an event. A `before` at the oldest entry gives an empty
 * page with `hasMore` false. A `before` naming no entry throws HistoryPageError.
 */
export function pageHistory(
  history: readonly HistoryEntry[],
  query: Pick<HistoryPageQuery, "before" | "limit">,
): HistoryPage {
  if (!Number.isSafeInteger(query.limit) || query.limit < 1) {
    throw new HistoryPageError("That history page size is not valid.");
  }
  let end = history.length;
  if (query.before !== null) {
    end = history.findIndex((entry) => entry.id === query.before);
    if (end < 0) {
      throw new HistoryPageError("That history page link is not valid.");
    }
  }
  const start = Math.max(0, end - query.limit);
  const entries = history.slice(start, end);
  const hasMore = start > 0;
  return { entries, hasMore, nextCursor: hasMore ? (entries[0]?.id ?? null) : null };
}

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

/**
 * The automation id a link carries: an explicit id field, else the ref. Real item links put
 * the bare automation id in `ref`; the older `automation:<id>` form is accepted too. Either
 * way the id must pass the same uid check before it can reach the CLI.
 */
function automationIdOf(link: Raw): string | null {
  const ref = str(link.ref);
  const fromRef =
    ref === null ? null : ref.startsWith("automation:") ? ref.slice("automation:".length) : ref;
  const id = str(link.automationId) ?? str(link.id) ?? fromRef;
  return id && isValidUid(id) ? id : null;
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
      automationId: kind === "automation" ? automationIdOf(link) : null,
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

const ATTACHMENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  html: "text/html",
  htm: "text/html",
  json: "application/json",
  csv: "text/csv",
  zip: "application/zip",
};

/** The MIME type a file name's extension names, or null when the extension is not known. */
export function attachmentTypeForName(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  return ATTACHMENT_TYPES[name.slice(dot + 1).toLowerCase()] ?? null;
}

/** The store's own `<upload id>/<name>` layout, whose files never change once committed. */
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isStoredAttachmentPath(path: string): boolean {
  const parts = path.split(/[\\/]/);
  const store = parts.lastIndexOf("agent-session-attachments");
  if (store < 0 || store !== parts.length - 3) return false;
  const name = parts[store + 2];
  return UPLOAD_ID.test(parts[store + 1] ?? "") && !!name && name !== ".upload.part";
}

/** One `@path` reference in comment text: its span and the path it names. */
interface RefSpan {
  start: number;
  end: number;
  path: string;
}

/**
 * Every file-reference span in comment text, in text order and never overlapping.
 * Quoted references are consumed as one unit anywhere in the text. Unquoted
 * references count only on lines that start with the reference — the form the
 * host appends after the comment body — so a path mentioned mid-sentence in
 * prose is never a reference. Within such a line, store-layout paths (whose
 * directories may contain spaces) win over bare tokens on the same span.
 */
function refSpansOf(text: string): RefSpan[] {
  const spans: RefSpan[] = [];
  for (const match of text.matchAll(/@"((?:\\.|[^"])*)"|@'([^']*)'/g)) {
    spans.push({
      start: match.index,
      end: match.index + match[0].length,
      path: (match[1] ?? match[2] ?? "").replace(/\\"/g, '"'),
    });
  }
  const layout =
    /(?:^|\s)@((?:~|\/|[A-Za-z]:[\\/])[A-Za-z0-9_.\-\\/ ]*agent-session-attachments[\\/][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[\\/][^\s"'\n]+)/gi;
  let offset = 0;
  for (const line of text.split("\n")) {
    const first = line.search(/\S/);
    if (first >= 0 && line[first] === "@" && line[first + 1] !== '"' && line[first + 1] !== "'") {
      for (const match of line.matchAll(layout)) {
        const path = match[1] as string;
        const start = offset + match.index + match[0].indexOf("@");
        spans.push({ start, end: start + 1 + path.length, path });
      }
      for (const match of line.matchAll(/@(\S+)/g)) {
        spans.push({
          start: offset + match.index,
          end: offset + match.index + match[0].length,
          path: match[1] as string,
        });
      }
    }
    offset += line.length + 1;
  }
  spans.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const kept: RefSpan[] = [];
  let coveredUntil = -1;
  for (const span of spans) {
    if (span.start >= coveredUntil) {
      kept.push(span);
      coveredUntil = span.end;
    }
  }
  return kept;
}

/**
 * `@path` file references in comment text, in text order. Only committed store
 * paths survive the caller's check; duplicates are dropped there.
 */
function fileRefsOf(text: string): string[] {
  return refSpansOf(text).map((span) => span.path);
}

/** A display name: the last path segment, control characters removed. */
function attachmentName(name: string, path: string): string {
  const leaf = (value: string) => {
    const segment = value.split(/[\\/]/).findLast((part) => part.length > 0) ?? "";
    return [...segment]
      .filter((char) => {
        const code = char.codePointAt(0) ?? 0;
        return code > 31 && code !== 127;
      })
      .join("");
  };
  return leaf(name).trim() || leaf(path).trim() || "attachment";
}

/**
 * A commented event's attachments, from the host-verified metadata on the event first.
 * Images ride in `data.images` as `{path, name, bytes}`: the structured field the host
 * writes for image files it copied into its attachment store (botItemCommentImages in
 * the installed shared/bots/bot-items.js; the same shape rides on question.images).
 * Other files have no structured field: when the host prepares a comment it copies
 * non-image files into the same store and appends `@<stored path>` references to the
 * comment text, claimed for the item chat, so file references are read from the text
 * but only ever in committed store shape. Listing is not serving: the read endpoint
 * re-verifies every resolved path against the real store root before sending bytes.
 * Entries shaped otherwise are dropped, and a path named twice is kept once. Ids are
 * `<event id>__<index>` in reply order: structured images first, then file references.
 */
function attachmentsOf(eventId: string, data: Raw): DetailAttachment[] {
  const out: DetailAttachment[] = [];
  const seen = new Set<string>();
  const add = (
    kind: DetailAttachment["kind"],
    path: string,
    name: string,
    bytes: number | null,
  ) => {
    if (seen.has(path)) return;
    seen.add(path);
    const display = attachmentName(name, path);
    out.push({
      id: `${eventId}__${out.length}`,
      kind,
      name: display,
      path,
      type: attachmentTypeForName(display),
      bytes,
    });
  };
  if (Array.isArray(data.images)) {
    for (const image of data.images) {
      if (!isObject(image)) continue;
      const { path, name, bytes } = image;
      if (typeof path !== "string" || path === "") continue;
      if (!isStoredAttachmentPath(path)) continue;
      if (typeof name !== "string" || name === "") continue;
      if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) continue;
      add("image", path, name, bytes);
    }
  }
  for (const path of fileRefsOf(str(data.text) ?? "")) {
    if (!isStoredAttachmentPath(path)) continue;
    add("file", path, path, null);
  }
  return out;
}

/**
 * The comment text with committed store references removed: a reference whose file already
 * shows beside the comment (as a download row, or as an image the host attached from
 * metadata) never renders as text. Only the matched spans are removed — surrounding
 * prose, including its whitespace, stays byte-identical — apart from the blank run or
 * stranded end whitespace a removal itself creates at its own site.
 */
function withoutFileRefs(text: string, paths: ReadonlySet<string>): string {
  const spans = refSpansOf(text).filter((span) => paths.has(span.path));
  if (!spans.length) return text;
  let out = text;
  for (const span of [...spans].reverse()) {
    out = out.slice(0, span.start) + out.slice(span.end);
    const at = span.start;
    let runStart = at;
    while (runStart > 0 && out[runStart - 1] === "\n") runStart--;
    let runEnd = at;
    while (runEnd < out.length && out[runEnd] === "\n") runEnd++;
    if (runEnd - runStart > 2) out = out.slice(0, runStart) + "\n\n" + out.slice(runEnd);
    if (out.slice(at).trim() === "") out = out.slice(0, at).replace(/\s+$/, "");
    else if (out.slice(0, at).trim() === "") out = out.slice(at).replace(/^\s+/, "");
  }
  return out;
}

/** The attachment with this id anywhere in the detail's history, or null when none matches. */
export function findAttachment(detail: ItemDetail, attachmentId: string): DetailAttachment | null {
  for (const entry of detail.history) {
    for (const attachment of entry.attachments ?? []) {
      if (attachment.id === attachmentId) return attachment;
    }
  }
  return null;
}

/** The detail as replies carry it: attachment store paths are server-side only. */
export function publicItemDetail(detail: ItemDetail): ItemDetail {
  if (!detail.history.some((entry) => entry.attachments?.length)) return detail;
  return {
    ...detail,
    history: detail.history.map((entry) => {
      if (!entry.attachments?.length) return entry;
      return {
        ...entry,
        attachments: entry.attachments.map((attachment) => ({
          id: attachment.id,
          kind: attachment.kind,
          name: attachment.name,
          type: attachment.type,
          bytes: attachment.bytes,
        })),
      };
    }),
  };
}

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
      const ending = isObject(data.ending) ? data.ending : null;
      const endingKind = ending ? str(ending.kind) : null;
      if (endingKind === "deadline") {
        return {
          kind: "wait_ended",
          text: name ? `Wait ended: ${name} ran` : "Wait ended when its automation ran",
        };
      }
      if (endingKind === "event") {
        const event = ending && isObject(ending.event) ? ending.event : null;
        const what = event ? [str(event.source), str(event.event)].filter(Boolean).join(" ") : "";
        return {
          kind: "wait_ended",
          text: name
            ? `Wait ended by an event: ${name}`
            : what
              ? `Wait ended by an event (${what})`
              : "Wait ended by an event",
        };
      }
      if (endingKind === "expired") {
        return {
          kind: "wait_ended",
          text: name ? `Wait ended without a wake: ${name}` : "Wait ended without a wake",
        };
      }
      if (endingKind === "cancelled") {
        return {
          kind: "wait_ended",
          text: name ? `Wait cancelled: ${name}` : "Wait cancelled",
        };
      }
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
    const id = str(event.id) ?? `event-${index}`;
    const attachments = kind === "commented" ? attachmentsOf(id, data) : [];
    // A reference whose file already shows beside the comment leaves the text:
    // download rows from text references, and images the host attached from
    // metadata (their text references were deduped into the image row).
    const shownPaths = new Set(attachments.flatMap((a) => (a.path ? [a.path] : [])));
    const shownData =
      shownPaths.size && typeof data.text === "string"
        ? { ...data, text: withoutFileRefs(data.text, shownPaths) }
        : data;
    entries.push({
      id,
      ...describeEvent(kind, shownData, botNames),
      ...author(event.actor, botNames),
      at,
      ...(attachments.length ? { attachments } : {}),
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
    closeNote: str(rawItem.closeNote),
    doneMeans: item.doneMeans,
    description: str(rawItem.description),
    // Read alone there is no list to resolve against; the server re-resolves for the reply.
    dependencies: resolveDependencyChain(item, []),
    questions: parsePendingQuestions(rawItem.question),
    wait: item.wait,
    workers: summarizeWorkers(rawItem.links, {
      owner: item.owner,
      assigneeIsSelf:
        isObject(rawItem.assignee) &&
        rawItem.assignee.kind === "bot" &&
        str(rawItem.assignee.name) === item.owner,
      status: item.status,
    }),
    version: itemVersion(rawItem.version),
    ...readLinks(rawItem.links),
    history: readHistory(rawEvents, botNames),
  };
}

/**
 * Reads one item from the details fixture: a JSON object of `orca bot item show --json` replies
 * keyed by uid. The generated long-history item (see longHistoryDetailReply in fixture.ts)
 * needs no file entry and is built in code instead. When `changedAt` is given (the card's
 * shifted time on the board), every time moves by the same amount so the details match the card.
 */
export function readDetailFixture(text: string, uid: string, changedAt: number | null): ItemDetail {
  let detail: ItemDetail;
  if (uid === LONG_HISTORY_ITEM_ID) {
    detail = parseItemDetail(JSON.stringify(longHistoryDetailReply()));
  } else {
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
    detail = parseItemDetail(JSON.stringify(replies[uid]));
  }
  if (changedAt === null || detail.changedAt === null) return detail;
  const shift = changedAt - detail.changedAt;
  return {
    ...detail,
    changedAt,
    wait:
      detail.wait === null
        ? null
        : {
            ...detail.wait,
            startedAt: detail.wait.startedAt === null ? null : detail.wait.startedAt + shift,
            automations: detail.wait.automations.map((automation) => ({
              ...automation,
              wakesAt: automation.wakesAt === null ? null : automation.wakesAt + shift,
            })),
          },
    history: detail.history.map((entry) => ({ ...entry, at: entry.at + shift })),
  };
}

/** The detail with its Depends on chain resolved against the full loaded list. */
export function withDependencyChain(
  detail: ItemDetail,
  allItems: readonly Item[],
  now: number = Date.now(),
): ItemDetail {
  return {
    ...detail,
    dependencies: resolveDependencyChain(
      {
        id: detail.id,
        owner: detail.owner,
        number: detail.number,
        title: detail.title,
        status: detail.status,
        description: detail.description,
      },
      allItems,
      now,
    ),
  };
}

export interface AutomationInfo {
  id: string;
  name: string;
  enabled: boolean | null;
  /** Plain schedule words like "Daily at 9:30", or null when the reply names no schedule. */
  schedule: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
}

/** One run in an automation's recent history, newest first. `error` is the failure summary, when present. */
export interface AutomationRun {
  status: string;
  at: number | null;
  error: string | null;
}

export interface AutomationDetail {
  automation: AutomationInfo;
  runs: AutomationRun[];
}

/**
 * Body of GET /api/automations/:id. A missing automation is `code: "not_found"`; an existing
 * automation with no runs is still `ok` with an empty run list, so the two read differently.
 */
export type AutomationResponse =
  { ok: true; detail: AutomationDetail } | { ok: false; error: string; code?: "not_found" };

/** The CLI said the automation does not exist. */
export class AutomationNotFoundError extends ParseError {}

/**
 * A CLI failure while loading an automation. `stage` and `code` are short safe names for the
 * log; the message never carries CLI text, so nothing raw can reach the client through it.
 */
export class AutomationFetchError extends Error {
  readonly stage: "show" | "runs";
  readonly code: string;

  constructor(stage: "show" | "runs", code: string) {
    super("Could not load the automation.");
    this.stage = stage;
    this.code = code;
  }
}

/** How many recent runs one automation read asks the CLI for. */
export const AUTOMATION_RUN_LIMIT = 5;

const AUTOMATION_DEADLINE_MS = 10_000;

function automationResult(stdout: string, fallback: string): Raw {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new ParseError("The Orca CLI returned output that is not JSON.");
  }
  if (!isObject(data)) throw new ParseError("The Orca CLI returned an unexpected shape.");
  if (data.ok === false) {
    const error = isObject(data.error) ? data.error : {};
    // The installed CLI answers a missing automation with exactly this reply: code
    // "runtime_error" and message "Automation not found." (seen from
    // `orca automations show --id 00000000-0000-4000-8000-000000000000 --json`, exit 1).
    // Matched exactly, never by substring, so an unrelated failure that merely mentions
    // "not found" (a socket error, say) stays a generic failure, not a missing automation.
    if (error.code === "runtime_error" && error.message === "Automation not found.") {
      throw new AutomationNotFoundError("That automation is no longer available.");
    }
    throw new ParseError(fallback);
  }
  if (data.ok !== true || !isObject(data.result)) {
    throw new ParseError("The Orca CLI returned a reply without a result.");
  }
  return data.result;
}

const WEEKDAYS: Record<string, string> = {
  MO: "Mon",
  TU: "Tue",
  WE: "Wed",
  TH: "Thu",
  FR: "Fri",
  SA: "Sat",
  SU: "Sun",
};

const CRON_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function clock(hour: number, minute: number): string {
  return `${hour}:${String(minute).padStart(2, "0")}`;
}

function intList(value: string | undefined): number[] | null {
  if (!value) return null;
  const parts = value.split(",").map((part) => part.trim());
  if (!parts.length || parts.some((part) => !/^\d+$/.test(part))) return null;
  const nums = parts.map(Number);
  return nums.every((n) => Number.isSafeInteger(n)) ? nums : null;
}

function timesAt(hours: number[] | null, minutes: number[] | null): string {
  if (!hours?.length) return "";
  const mins = minutes?.length ? minutes : [0];
  return ` at ${hours.flatMap((hour) => mins.map((minute) => clock(hour, minute))).join(", ")}`;
}

const every = (n: number, one: string, many: string) => (n === 1 ? one : `Every ${n} ${many}`);

/** Plain words for a five-field cron string, or null when it is not one this board can phrase. */
function cronSchedule(rrule: string): string | null {
  const fields = rrule.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minField = "", hourField = "", domField = "", monField = "", dowField = ""] = fields;
  const mins = intList(minField);
  const hours = intList(hourField);
  const inRange = (list: number[] | null, max: number) => list?.every((n) => n <= max) ?? false;
  if (
    mins &&
    hours &&
    inRange(mins, 59) &&
    inRange(hours, 23) &&
    domField === "*" &&
    monField === "*"
  ) {
    if (dowField === "*") return `Daily${timesAt(hours, mins)}`;
    const days = intList(dowField);
    if (days?.every((day) => day <= 7)) {
      const words = days.flatMap((day) => {
        const word = CRON_WEEKDAYS[day === 7 ? 0 : day];
        return word ? [word] : [];
      });
      if (words.length === days.length)
        return `Weekly on ${words.join(", ")}${timesAt(hours, mins)}`;
    }
    return null;
  }
  // An hourly reading is only faithful with no day, month, or weekday restriction.
  if (
    hourField === "*" &&
    inRange(mins, 59) &&
    domField === "*" &&
    monField === "*" &&
    dowField === "*"
  )
    return `Every hour at minute ${(mins as number[]).join(", ")}`;
  return null;
}

const CUSTOM_SCHEDULE = "Custom schedule";

/** One-time schedule words for a single run time: "Once on Jan 15, 2027 at 9:30". */
function onceSchedule(at: number, timezone: string | null): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone ?? "UTC",
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(at));
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    const hour = String(Number(get("hour")));
    return `Once on ${get("month")} ${get("day")}, ${get("year")} at ${hour}:${get("minute")}`;
  } catch {
    const date = new Date(at);
    return `Once on ${date.toISOString().slice(0, 10)} at ${clock(date.getUTCHours(), date.getUTCMinutes())}`;
  }
}

/**
 * Plain words for an RRULE (or cron) string. The whole rule is validated first; a well-formed
 * one-time rule (COUNT=1) then reads with its single date and time. Any recurrence constraint
 * this phrasing does not account for (an end count or date, a restricted month or day part
 * the label would silently drop, an ordinal weekday, a malformed interval or weekday list)
 * reads as a generic custom schedule instead of a plain Daily or Weekly it is not.
 */
function rruleSchedule(rrule: string, raw: Raw): string {
  if (rrule.trim().split(/\s+/).length === 5) {
    return cronSchedule(rrule) ?? CUSTOM_SCHEDULE;
  }
  const parts = new Map<string, string>();
  let malformed = false;
  for (const piece of rrule.split(";")) {
    const eq = piece.indexOf("=");
    if (eq > 0) {
      const key = piece.slice(0, eq).trim().toUpperCase();
      const value = piece.slice(eq + 1).trim();
      if (key === "" || value === "" || parts.has(key)) malformed = true;
      parts.set(key, value);
    } else {
      // No key=value here: an empty segment from a leading, trailing, or doubled
      // separator, or a bare word. Either way the rule is not well-formed.
      malformed = true;
    }
  }
  if (malformed) return CUSTOM_SCHEDULE;
  for (const key of parts.keys()) {
    if (key === "UNTIL") return CUSTOM_SCHEDULE;
    if (key === "COUNT" && parts.get("COUNT") !== "1") return CUSTOM_SCHEDULE;
    if (!["FREQ", "INTERVAL", "BYHOUR", "BYMINUTE", "BYDAY", "BYMONTHDAY", "COUNT"].includes(key))
      return CUSTOM_SCHEDULE;
  }
  const freq = parts.get("FREQ")?.toUpperCase();
  if (!["YEARLY", "MONTHLY", "WEEKLY", "DAILY", "HOURLY", "MINUTELY"].includes(freq ?? ""))
    return CUSTOM_SCHEDULE;
  // The whole rule is validated before any label, one-time included. A constraint this
  // phrasing cannot express faithfully (a bad interval, clock, or month-day value,
  // including valid forms like BYMONTHDAY=-1) is a custom schedule, never a partial
  // plain reading that silently drops it.
  const intervalList = parts.has("INTERVAL") ? intList(parts.get("INTERVAL")) : [1];
  const interval = intervalList?.length === 1 ? (intervalList[0] ?? 0) : 0;
  if (interval < 1) return CUSTOM_SCHEDULE;
  const hours = parts.has("BYHOUR") ? intList(parts.get("BYHOUR")) : null;
  const minutes = parts.has("BYMINUTE") ? intList(parts.get("BYMINUTE")) : null;
  if (parts.has("BYHOUR") && (!hours || hours.some((hour) => hour > 23))) return CUSTOM_SCHEDULE;
  if (parts.has("BYMINUTE") && (!minutes || minutes.some((minute) => minute > 59)))
    return CUSTOM_SCHEDULE;
  // A minute restriction with no hour cannot be expressed beside a clock it does not set.
  if (parts.has("BYMINUTE") && !parts.has("BYHOUR")) return CUSTOM_SCHEDULE;
  const monthDays = parts.has("BYMONTHDAY") ? intList(parts.get("BYMONTHDAY")) : null;
  if (parts.has("BYMONTHDAY") && (!monthDays || monthDays.some((day) => day < 1 || day > 31)))
    return CUSTOM_SCHEDULE;
  let dayTokens: string[] = [];
  if (parts.has("BYDAY")) {
    const rawTokens = (parts.get("BYDAY") ?? "")
      .split(",")
      .map((token) => token.trim().toUpperCase());
    if (rawTokens.some((token) => token === "")) return CUSTOM_SCHEDULE;
    if (rawTokens.some((token) => /^[-+0-9]/.test(token) || WEEKDAYS[token] === undefined))
      return CUSTOM_SCHEDULE;
    dayTokens = rawTokens;
  }
  // Frequency-specific restrictions, checked before the one-time branch so an invalid
  // combination (weekly with a month-day, say) never earns a date label. Yearly keeps
  // month-day and weekday parts custom: without a month part this phrasing cannot
  // say faithfully which days a yearly rule lands on.
  const restricted = (keys: string[]) => keys.some((key) => parts.has(key));
  switch (freq) {
    case "YEARLY":
      if (restricted(["BYDAY", "BYMONTHDAY"])) return CUSTOM_SCHEDULE;
      break;
    case "MONTHLY":
      if (restricted(["BYDAY"])) return CUSTOM_SCHEDULE;
      break;
    case "WEEKLY":
      if (restricted(["BYMONTHDAY"])) return CUSTOM_SCHEDULE;
      break;
    case "DAILY":
      if (restricted(["BYDAY", "BYMONTHDAY"])) return CUSTOM_SCHEDULE;
      break;
    case "HOURLY":
    case "MINUTELY":
      if (restricted(["BYHOUR", "BYMINUTE", "BYDAY", "BYMONTHDAY"])) return CUSTOM_SCHEDULE;
      break;
    default:
      return CUSTOM_SCHEDULE;
  }
  if (parts.get("COUNT") === "1") {
    // Prefer the known next occurrence over the recurrence start when both are given.
    const at = validTime(raw.nextRunAt) ?? validTime(raw.dtstart);
    return at === null ? "Runs once" : onceSchedule(at, str(raw.timezone));
  }
  const times = timesAt(hours, minutes);
  switch (freq) {
    case "YEARLY":
      return `${every(interval, "Yearly", "years")}${times}`;
    case "MONTHLY":
      return `${every(interval, "Monthly", "months")}${monthDays ? ` on day ${monthDays.join(", ")}` : ""}${times}`;
    case "WEEKLY": {
      const words = dayTokens.map((token) => WEEKDAYS[token] ?? "");
      return `${every(interval, "Weekly", "weeks")}${words.length ? ` on ${words.join(", ")}` : ""}${times}`;
    }
    case "DAILY":
      return `${every(interval, "Daily", "days")}${times}`;
    case "HOURLY":
      return every(interval, "Hourly", "hours");
    case "MINUTELY":
      return every(interval, "Every minute", "minutes");
    default:
      return CUSTOM_SCHEDULE;
  }
}

function triggerSchedule(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  const parts = raw.flatMap((trigger) => {
    if (!isObject(trigger)) return [];
    const text = [str(trigger.source), str(trigger.event)].filter(Boolean).join(" ");
    return text ? [text] : [];
  });
  return parts.length ? `Runs on ${parts.join(", ")}` : null;
}

function scheduleOf(raw: Raw): string | null {
  const triggers = triggerSchedule(raw.on);
  const once = isObject(raw.once) ? raw.once : null;
  if (once) {
    const by = validTime(once.by);
    if (by !== null) {
      const when = onceSchedule(by, str(raw.timezone));
      return triggers ? `Runs once on an event or ${when.replace(/^Once on /, "")}` : when;
    }
    return triggers ? triggers.replace(/^Runs on /, "Runs once on ") : "Runs once";
  }
  const rrule = str(raw.rrule);
  if (rrule) return rruleSchedule(rrule, raw);
  if (triggers) return triggers;
  // No recurrence and no trigger, only a start time: a one-time deadline schedule.
  const start = validTime(raw.dtstart);
  return start === null ? null : onceSchedule(start, str(raw.timezone));
}

/**
 * Parses the stdout of `orca automations show --id <id> --json`. Throws ParseError on bad JSON, a
 * malformed reply, or a CLI error, and AutomationNotFoundError when the CLI says it is missing.
 */
export function parseAutomationShow(stdout: string): AutomationInfo {
  const result = automationResult(stdout, "The Orca CLI could not show the automation.");
  if (!isObject(result.automation))
    throw new ParseError("The Orca CLI returned a reply without an automation.");
  const raw = result.automation;
  const id = str(raw.id);
  if (!id) throw new ParseError("The Orca CLI returned an automation without an id.");
  return {
    id,
    name: str(raw.name) ?? "Automation",
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : null,
    schedule: scheduleOf(raw),
    nextRunAt: validTime(raw.nextRunAt),
    lastRunAt: validTime(raw.lastRunAt),
  };
}

/**
 * Fixed one-sentence summaries for the run error codes Orca records. Orca can persist raw
 * launch exception text in a run's error, so the client only ever sees one of these fixed
 * sentences, chosen by code; the raw message, stack, and paths never pass through.
 */
const RUN_ERROR_SUMMARIES: Record<string, string> = {
  agentNeverStarted: "The run could not start.",
  agentDidNotStartSlept: "The run could not start.",
  newWorkspaceDidNotStart: "The run could not start.",
  chatDidNotTakeRun: "The run could not start.",
  terminalDidNotStart: "The run could not start.",
  agentCommandMissing: "The run could not start its tool.",
  agentInterrupted: "The run was interrupted.",
  agentInterruptedOpenChat: "The run was interrupted.",
  watchTimedOut: "The run did not finish in time.",
  agentNoResultWithin6h: "The run did not finish in time.",
  precheckDidNotExit: "The precheck did not finish.",
  noDispatchHost: "The run had nowhere to run.",
  noRunnableHost: "The run had nowhere to run.",
  targetMissing: "The run had nowhere to run.",
  targetUnavailable: "The run had nowhere to run.",
  targetReplaced: "The run had nowhere to run.",
  workspaceHostAmbiguous: "The run had nowhere to run.",
  legacyTwinHosts: "The run had nowhere to run.",
  unevaluableSchedule: "Orca could not read the schedule.",
  missedGraceWindow: "The run was too late to start.",
  automationChanged: "The automation changed before the run started.",
  destinationChanged: "The automation changed before the run started.",
  projectSetupMissing: "The run setup was not ready.",
  projectSetupNotReady: "The run setup was not ready.",
  targetSetupMismatch: "The run setup was not ready.",
  repoUnavailable: "The run setup was not ready.",
  repoDetached: "The run setup was not ready.",
  projectPathChanged: "The run setup was not ready.",
  wslMoveInProgress: "The run was skipped while its project moves.",
  wslMoveOwnedByHost: "The run was skipped while its project moves.",
  wslDistroStopped: "The run was skipped while its project moves.",
  wslBridgeOffline: "The run was skipped while its project moves.",
  botsOff: "The run was skipped because its bot was unavailable.",
  botsOffByTeam: "The run was skipped because its bot was unavailable.",
  botMissing: "The run was skipped because its bot was unavailable.",
  botFolderMissing: "The run was skipped because its bot was unavailable.",
  botPaused: "The run was skipped because its bot was unavailable.",
  earlierRunQueued: "An earlier run was still waiting, so this one was skipped.",
  sessionBusy: "The session was busy.",
  runCancelled: "The run was cancelled.",
  agentNoCompletion: "The run did not finish.",
  agentDidNotComplete: "The run did not finish.",
  agentResultNotRecorded: "The run did not finish.",
  agentStoppedReporting: "The run did not finish.",
  agentUnconfirmedAfterRestart: "The run did not finish.",
  agentDidNotReceiveQueuedPrompt: "The run did not finish.",
  agentCouldNotConfirmPromptOpenChatRunningItAgain: "The run did not finish.",
  agentCouldNotConfirmPromptOpenChat: "The run did not finish.",
  agentCouldNotConfirmPromptOpenRun: "The run did not finish.",
  hooksReviewBlocked: "The run waits for a hooks review.",
  remoteSchedulingUnavailable: "The run cannot start on a remote server yet.",
  managedHostServer: "The run needs a migration before it can start.",
};

const GENERIC_RUN_ERROR = "The run failed.";

/** The fixed failure summary for one run, or null when it carries no error. Raw CLI error text never survives. */
function runErrorOf(raw: Raw): string | null {
  const code = str(raw.errorCode) ?? (isObject(raw.error) ? str(raw.error.code) : null);
  const hasError =
    code !== null ||
    (typeof raw.error === "string" && raw.error.trim() !== "") ||
    isObject(raw.error);
  if (!hasError) return null;
  // Own-property check only: a plain lookup would resolve inherited names like
  // "toString" or "constructor" to Object.prototype members instead of falling back.
  if (code !== null && Object.hasOwn(RUN_ERROR_SUMMARIES, code)) {
    return RUN_ERROR_SUMMARIES[code] ?? GENERIC_RUN_ERROR;
  }
  return GENERIC_RUN_ERROR;
}

/**
 * Parses the stdout of `orca automations runs --id <id> --limit 5 --json`, newest first as sent.
 * Throws like parseAutomationShow. A run's `error` is always one of the fixed summaries above.
 */
export function parseAutomationRuns(stdout: string): AutomationRun[] {
  const result = automationResult(stdout, "The Orca CLI could not list the automation runs.");
  if (!Array.isArray(result.runs))
    throw new ParseError("The Orca CLI returned a reply without runs.");
  return result.runs.flatMap((raw) => {
    if (!isObject(raw)) return [];
    return [
      {
        status: str(raw.status)?.toLowerCase() ?? "unknown",
        at:
          validTime(raw.startedAt) ??
          validTime(raw.createdAt) ??
          validTime(raw.scheduledFor) ??
          validTime(raw.dispatchedAt),
        error: runErrorOf(raw),
      },
    ];
  });
}

/** The spawn errno when it is a short plain token, else a fixed name. */
function safeCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]+$/.test(code) && code.length <= 20
    ? code
    : "unavailable";
}

async function callAutomation<T>(
  run: Runner,
  args: string[],
  parse: (stdout: string) => T,
  stage: "show" | "runs",
  signal: AbortSignal,
): Promise<T> {
  let out: Awaited<ReturnType<Runner>>;
  try {
    out = await run(args, signal);
  } catch (error) {
    throw new AutomationFetchError(stage, signal.aborted ? "timeout" : safeCode(error));
  }
  if (out.code !== 0) {
    // The CLI prints its JSON error on stdout even when it exits non-zero; only a
    // not-found answer is read from it, everything else stays a plain failure.
    if (out.stdout.trim()) {
      try {
        parse(out.stdout);
      } catch (error) {
        if (error instanceof AutomationNotFoundError) throw error;
        throw new AutomationFetchError(stage, "cli_failed");
      }
    }
    throw new AutomationFetchError(stage, "cli_failed");
  }
  try {
    return parse(out.stdout);
  } catch (error) {
    if (error instanceof AutomationNotFoundError) throw error;
    throw new AutomationFetchError(stage, "bad_reply");
  }
}

/**
 * Reads one automation and its recent runs with two read-only commands. The id is checked
 * before anything runs, so it can never reach the CLI as a flag. A failure that is not a
 * not-found answer throws AutomationFetchError with a safe stage and code only.
 */
export async function fetchAutomationDetail(
  run: Runner,
  id: string,
  { deadlineMs = AUTOMATION_DEADLINE_MS }: { deadlineMs?: number } = {},
): Promise<AutomationDetail> {
  if (!isValidUid(id)) throw new AutomationFetchError("show", "invalid_id");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    const automation = await callAutomation(
      run,
      ["automations", "show", "--id", id, "--json"],
      parseAutomationShow,
      "show",
      controller.signal,
    );
    const runs = await callAutomation(
      run,
      ["automations", "runs", "--id", id, "--limit", String(AUTOMATION_RUN_LIMIT), "--json"],
      parseAutomationRuns,
      "runs",
      controller.signal,
    );
    return { automation, runs };
  } catch (error) {
    if (controller.signal.aborted && !(error instanceof AutomationNotFoundError)) {
      if (error instanceof AutomationFetchError)
        throw new AutomationFetchError(error.stage, "timeout");
      throw new AutomationFetchError("show", "timeout");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads one automation from the automations fixture: CLI-shaped show and runs replies keyed by
 * id. An id with no entry reads as not found, exactly like the CLI answer.
 */
export function readAutomationFixture(text: string, id: string): AutomationDetail {
  let entries: unknown;
  try {
    entries = JSON.parse(text);
  } catch {
    throw new ParseError("The automations fixture is not JSON.");
  }
  if (!isObject(entries))
    throw new ParseError("The automations fixture must be an object keyed by automation id.");
  if (!Object.hasOwn(entries, id))
    throw new AutomationNotFoundError("That automation is no longer available.");
  const entry = entries[id];
  if (!isObject(entry) || !("show" in entry) || !("runs" in entry))
    throw new ParseError("The automations fixture entry is missing its show or runs reply.");
  return {
    automation: parseAutomationShow(JSON.stringify(entry.show)),
    runs: parseAutomationRuns(JSON.stringify(entry.runs)),
  };
}
