import type { HistoryEntry } from "./detail";

/**
 * Change marks for the "new since you last looked" card dot.
 *
 * A details load stores, per item, the newest event overall and the newest
 * event not written by Seth himself ("others") — the same split the CLI item
 * carries as lastEventId and othersLastEventId on detail replies. The board
 * list reply carries no event ids in the fixture shape, so its per-item
 * activity time (changedAt) is the fallback identity: the strongest
 * identifier the list payload actually carries.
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

const markOf = (value: unknown): SeenMark | null => {
  if (!isObject(value)) return null;
  const id = typeof value.id === "string" && value.id.trim() !== "" ? value.id : null;
  const at =
    typeof value.at === "number" && Number.isFinite(value.at) && value.at > 0 ? value.at : null;
  return { id, at };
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
   * Whether the card shows the new-since-you-looked dot. With no baseline the
   * card was never opened, so there is no dot. When the payload carries the
   * newest by-someone-else event id, a different id dots the card and Seth's
   * own newer events never do, because they leave that id unchanged. Without
   * event ids the payload's activity time compares against the stored newest
   * time. Either way, an unseen mark already observed this session keeps the
   * dot across refreshes with older or equal payloads.
   */
  hasUnseen(item: UnseenItem): boolean {
    const base = this.#viewed.get(item.id);
    if (!base) return false;
    const memo = this.#unseenSeen.get(item.id);
    const othersId =
      typeof item.othersLastEventId === "string" && item.othersLastEventId.trim() !== ""
        ? item.othersLastEventId
        : item.othersLastEventId === null
          ? null
          : undefined;
    if (othersId !== undefined) {
      if (othersId !== null && othersId !== base.others.id) {
        this.#unseenSeen.set(item.id, othersId);
        return true;
      }
      // The payload names the same others event as the baseline (or none at
      // all): only an unseen mark remembered from an earlier payload this
      // session keeps the dot, so a reverted payload never clears it.
      return memo !== undefined;
    }
    if (memo !== undefined) return true;
    if (base.last.at !== null && item.changedAt > base.last.at) {
      this.#unseenSeen.set(item.id, `at:${item.changedAt}`);
      return true;
    }
    return false;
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
