import type { HistoryEntry } from "./detail";

/**
 * Change marks for the "new since you last looked" card dot.
 *
 * A details load stores, per item, the newest event overall and the newest
 * event not written by Seth himself ("others") — the same split the CLI item
 * carries as lastEventId and othersLastEventId on detail replies. The board
 * comparison reads those same two ids when the list reply carries them: the
 * newest event overall is someone else's exactly when the two ids agree. A
 * list reply with no event ids cannot prove whose the newest event is, so
 * its activity time alone never sets the dot.
 */

/** One stored event mark: its id and time, either or both null when unknown. */
export interface SeenMark {
  id: string | null;
  at: number | null;
}

/** What one details load recorded for an item: newest overall, and newest by someone else. */
export interface LastViewed {
  last: SeenMark;
  others: SeenMark;
}

/** The part of a board item the unseen decision reads. */
export interface UnseenItem {
  id: string;
  changedAt: number;
  /** The newest event's id, present only when the list reply carried one. */
  lastEventId?: string | null;
  /** The newest event by someone other than Seth, present only when the list reply carried one. */
  othersLastEventId?: string | null;
}

/** The newest entry, by time, keeping the later position when times tie. Nulls when history is empty. */
function newestOf(entries: readonly HistoryEntry[]): SeenMark {
  let best: HistoryEntry | null = null;
  for (const entry of entries) {
    if (best === null || entry.at >= best.at) best = entry;
  }
  return best ? { id: best.id, at: best.at } : { id: null, at: null };
}

/** The marks a details load stores: newest overall, and newest not written by Seth (authorKind "you"). */
export function viewedFromHistory(history: readonly HistoryEntry[]): LastViewed {
  return {
    last: newestOf(history),
    others: newestOf(history.filter((entry) => entry.authorKind !== "you")),
  };
}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * One stored mark, strictly read: the id and at fields must both be present, the id a
 * non-empty string or null, the time a positive finite number or null, and the two
 * standing or falling together, since a mark names one event. Anything else is not a
 * mark at all, and the caller drops only that item's baseline.
 */
const markOf = (value: unknown): SeenMark | null => {
  if (!isObject(value) || !("id" in value) || !("at" in value)) return null;
  const idOk = value.id === null || (typeof value.id === "string" && value.id.trim() !== "");
  const atOk =
    value.at === null ||
    (typeof value.at === "number" && Number.isFinite(value.at) && value.at > 0);
  if (!idOk || !atOk || (value.id === null) !== (value.at === null)) return null;
  return { id: value.id as string | null, at: value.at as number | null };
};

/**
 * Reads a stored last-viewed value: a JSON object keyed by item id. Malformed
 * JSON, a non-object value, or a malformed entry all read as no baseline, so a
 * bad stored value never dots a card and never blocks a fresh record.
 */
export function parseLastViewed(value: string | null): Map<string, LastViewed> {
  const out = new Map<string, LastViewed>();
  if (!value) return out;
  let data: unknown;
  try {
    data = JSON.parse(value);
  } catch {
    return out;
  }
  if (!isObject(data)) return out;
  for (const [id, entry] of Object.entries(data)) {
    if (!isObject(entry)) continue;
    const last = markOf(entry.last);
    const others = markOf(entry.others);
    if (last && others) out.set(id, { last, others });
  }
  return out;
}

/** Minimal storage the tracker needs, so tests can pass a fake and the browser passes localStorage. */
export interface SeenStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

/**
 * Tracks what Seth last saw per item, in this browser only.
 *
 * Baselines are written only by a details load (recordViewed). Reading the
 * board never writes a baseline, so a refresh alone never clears a dot. A
 * newer event by someone else seen on the board is remembered in memory for
 * this session, so the dot also survives a later refresh whose payload is
 * older or equal (a deleted or superseded event) without flickering. A card
 * with no baseline was never opened and never shows the dot.
 */
export class UnseenTracker {
  readonly #storage: SeenStorage;
  readonly #key: string;
  readonly #viewed: Map<string, LastViewed>;
  /** Unseen marks observed on board payloads this session, keyed by item id. Baseline writes clear them. */
  readonly #unseenSeen = new Map<string, string>();

  constructor(storage: SeenStorage, key = LAST_VIEWED_KEY) {
    this.#storage = storage;
    this.#key = key;
    let stored: string | null = null;
    try {
      stored = storage.getItem(key);
    } catch {
      stored = null;
    }
    this.#viewed = parseLastViewed(stored);
  }

  /** The stored baseline for one item, or undefined when its details were never loaded here. */
  viewed(itemId: string): LastViewed | undefined {
    return this.#viewed.get(itemId);
  }

  /** Stores the marks from a details load and clears any remembered unseen mark for the item. */
  recordViewed(itemId: string, viewed: LastViewed): void {
    this.#viewed.set(itemId, viewed);
    this.#unseenSeen.delete(itemId);
    try {
      this.#storage.setItem(this.#key, JSON.stringify(Object.fromEntries(this.#viewed)));
    } catch {
      // Storage can be full or blocked; the in-memory baseline still applies this session.
    }
  }

  /**
   * Whether the card shows the new-since-you-looked dot. The newest event overall
   * decides: the dot shows only when that event is strictly newer than the stored
   * mark and is someone else's. An owner event at the head never dots, even with an
   * unseen others event behind it, and an older or equal-time others event never
   * dots. With no baseline the card was never opened, so there is no dot. When the
   * payload carries no event ids it cannot prove whose the newest event is, so
   * activity time alone never dots. Once dotted, the dot stays across refreshes and
   * redraws until a details load replaces the stored mark: a later payload whose
   * newest event is the owner's, or older, never silently undots it.
   */
  hasUnseen(item: UnseenItem): boolean {
    const base = this.#viewed.get(item.id);
    if (!base) return false;
    // A dot already earned this session stands until a details load replaces the
    // baseline (recordViewed clears this), whatever later payloads say.
    if (this.#unseenSeen.has(item.id)) return true;
    const lastId =
      typeof item.lastEventId === "string" && item.lastEventId.trim() !== ""
        ? item.lastEventId
        : undefined;
    if (lastId === undefined) return false;
    if (lastId === base.last.id) return false;
    // The newest event overall is someone else's exactly when it is also the
    // newest by-someone-else event the payload carries.
    const othersId =
      typeof item.othersLastEventId === "string" && item.othersLastEventId.trim() !== ""
        ? item.othersLastEventId
        : null;
    if (othersId === null || othersId !== lastId) return false;
    if (base.last.at !== null && item.changedAt <= base.last.at) return false;
    this.#unseenSeen.set(item.id, lastId);
    return true;
  }
}

/** Where the per-item baselines live in this browser. */
export const LAST_VIEWED_KEY = "orca-board:last-viewed";

const browserStorage: SeenStorage = {
  getItem: (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem: (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Storage can be full or blocked; the in-memory baseline still applies this session.
    }
  },
};

/** The board's one tracker, backed by this browser's storage. */
export const lastViewed = new UnseenTracker(browserStorage);

/** Stores what a loaded detail showed, keyed by its item, clearing that card's dot. */
export function recordViewedDetail(detail: { id: string; history: readonly HistoryEntry[] }): void {
  lastViewed.recordViewed(detail.id, viewedFromHistory(detail.history));
}
