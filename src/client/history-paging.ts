import type { HistoryEntry } from "../detail";

/**
 * Older-history paging for the details window. The initial detail read asks for the
 * newest page only; each "Load older" click asks for the next older page with the
 * cursor the last reply named. One click loads one page. These helpers are pure so
 * the merge, cursor, and scroll-anchor rules can be tested without a browser.
 */

/** Events per history page in the details window. Within the server clamp of 50. */
export const HISTORY_PAGE_SIZE = 20;

/** Where a paged detail reply says older history stands: more pages, and the cursor for the next one. */
export interface HistoryPagingInfo {
  hasMore: boolean;
  nextCursor: string | null;
}

/**
 * Reads the paging fields of a detail reply. A full-history reply carries neither
 * field and reads as null, so its history renders with no affordance. A reply that
 * claims more pages without naming a cursor cannot page safely and also reads as
 * null; a finished page reads with no cursor.
 */
export function pagingInfoOf(hasMore: unknown, nextCursor: unknown): HistoryPagingInfo | null {
  if (hasMore !== true && hasMore !== false) return null;
  if (hasMore === false) return { hasMore: false, nextCursor: null };
  if (typeof nextCursor !== "string" || nextCursor === "") return null;
  return { hasMore: true, nextCursor };
}

/** The newest-page read: one page of the newest events, with paging fields on the reply. */
export function initialHistoryUrl(uid: string): string {
  return `/api/items/${encodeURIComponent(uid)}?limit=${HISTORY_PAGE_SIZE}`;
}

/** One older page: the newest events older than the cursor event, exclusive. */
export function olderHistoryUrl(uid: string, before: string): string {
  return `/api/items/${encodeURIComponent(uid)}?before=${encodeURIComponent(before)}&limit=${HISTORY_PAGE_SIZE}`;
}

export interface OlderMerge {
  /** Every loaded entry, oldest first: the new page ahead of what was already loaded. */
  merged: HistoryEntry[];
  /** The page entries not already loaded, oldest first: the rows still to insert. */
  added: HistoryEntry[];
}

/**
 * Merges one older page into the loaded history. Pages arrive oldest first and sit
 * older than every loaded entry, so the merged list is the page ahead of the loaded
 * list. Entries whose id is already loaded are dropped, as are repeats inside the
 * page itself, so no event ever shows twice.
 */
export function mergeOlderEntries(
  existing: readonly HistoryEntry[],
  page: readonly HistoryEntry[],
): OlderMerge {
  const seen = new Set(existing.map((entry) => entry.id));
  const added: HistoryEntry[] = [];
  for (const entry of page) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    added.push(entry);
  }
  return { merged: [...added, ...existing], added };
}

/**
 * Merges a refreshed newest page into already-loaded history, as after an
 * upload. The refreshed page holds the newest events, oldest first; loaded
 * entries it does not name keep their older place ahead of it, so pages
 * loaded before the refresh stay loaded, and entries it names take the
 * refreshed copy, so no event shows twice.
 */
export function mergeRefreshedEntries(
  existing: readonly HistoryEntry[],
  refreshed: readonly HistoryEntry[],
): HistoryEntry[] {
  const refreshedIds = new Set(refreshed.map((entry) => entry.id));
  return [...existing.filter((entry) => !refreshedIds.has(entry.id)), ...refreshed];
}

/**
 * The scroll position that puts the anchor event back where it sat before an
 * insertion: the old scroll position moves by however far the insertion moved the
 * anchor within the scrolled content. An insertion below the anchor moves nothing;
 * one above it carries the viewport down by the inserted height.
 */
export function scrollTopForAnchor(
  beforeScrollTop: number,
  beforeAnchorOffset: number,
  afterAnchorOffset: number,
): number {
  if (
    !Number.isFinite(beforeScrollTop) ||
    !Number.isFinite(beforeAnchorOffset) ||
    !Number.isFinite(afterAnchorOffset)
  ) {
    return Number.isFinite(beforeScrollTop) && beforeScrollTop > 0 ? beforeScrollTop : 0;
  }
  const next = beforeScrollTop + (afterAnchorOffset - beforeAnchorOffset);
  return Math.max(0, next);
}
