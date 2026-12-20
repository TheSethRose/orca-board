import { type Item, itemLabel, relativeTime, validTime } from "./board";

/** Shown in the search panel before anything is typed. */
export const SEARCH_EMPTY_HINT = "Type a title word, item number, bot name, or PR number.";

/** Shown in the search panel when a typed query matches nothing. */
export const SEARCH_NO_MATCH = "No items match that search.";

/** Whether the item has finished: Done or Canceled, the statuses the board columns never keep showing forever. */
export function isFinished(item: Pick<Item, "status">): boolean {
  return item.status === "done" || item.status === "canceled";
}

/**
 * When a finished item closed: its `closedAt` finish time, falling back to its
 * last change time when the CLI gave no finish time (the same fallback the
 * 24-hour Done window uses). Null for open items and for items with no usable
 * time at all.
 */
export function closeTimeOf(item: Pick<Item, "status" | "closedAt" | "changedAt">): number | null {
  if (!isFinished(item)) return null;
  return validTime(item.closedAt) ?? validTime(item.changedAt);
}

/**
 * The close line a search result shows for a finished item, like
 * "Closed 3d ago · Shipped to production.", or null for an open item. The
 * reason is the item's close note when the loaded data carries one; with no
 * note the line is the close time alone, so a missing reason never reads as
 * an invented one.
 */
export function closeSummary(
  item: Pick<Item, "status" | "closedAt" | "changedAt" | "closeNote">,
  now: number = Date.now(),
): string | null {
  if (!isFinished(item)) return null;
  const reason = item.closeNote?.trim() ? item.closeNote.trim() : null;
  const at = closeTimeOf(item);
  const when = at === null ? null : relativeTime(at, now);
  if (when !== null && reason !== null) return `Closed ${when} · ${reason}`;
  if (when !== null) return `Closed ${when}`;
  return reason !== null ? `Closed · ${reason}` : "Closed";
}

const BARE_NUMBER = /^#?\s*(\d+)$/;
const PR_NUMBER = /^(?:pr|pull request)\s*#?\s*(\d+)$/i;

/**
 * The number a query names exactly: bare digits with an optional `#` match an
 * item number or a PR number, while a PR reference like "PR #214" names a PR
 * number only.
 */
function exactNumber(query: string): { number: number; prOnly: boolean } | null {
  const prMatch = PR_NUMBER.exec(query);
  const match = prMatch ?? BARE_NUMBER.exec(query);
  if (!match?.[1]) return null;
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { number, prOnly: prMatch !== null };
}

function numberMatches(item: Item, exact: { number: number; prOnly: boolean }): boolean {
  if (exact.prOnly) return item.pr?.number === exact.number;
  return item.number === exact.number || item.pr?.number === exact.number;
}

/**
 * Searches the loaded items by title text, item number (bare or with `#`),
 * owning bot name, qualified bot-and-number label, or pull request reference,
 * case-insensitively. A query that names a number exactly matches that item
 * number or that pull request number (a PR-prefixed query matches the pull
 * request number only); any other query matches as plain text inside the
 * title, the bot name, or the bot-and-number label.
 *
 * The list is the board's full loaded list, before the bot filter, hidden
 * bots or columns, the 24-hour Done window, or a Done clear hide anything, so
 * finished work is found wherever the board stopped showing it. Exact number
 * matches come first, then newest change first. An empty query matches
 * nothing.
 */
export function searchItems(items: readonly Item[], query: string): Item[] {
  const text = query.trim();
  if (!text) return [];
  const lower = text.toLowerCase();
  const exact = exactNumber(text);
  const seen = new Set<string>();
  const hits: { item: Item; exact: boolean }[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const isExact = exact !== null && numberMatches(item, exact);
    const label = itemLabel(item);
    const textHit =
      item.title.toLowerCase().includes(lower) ||
      item.owner.toLowerCase().includes(lower) ||
      label?.toLowerCase().includes(lower) === true;
    if (isExact || textHit) hits.push({ item, exact: isExact });
  }
  hits.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.item.changedAt !== b.item.changedAt) return b.item.changedAt - a.item.changedAt;
    return a.item.id.localeCompare(b.item.id);
  });
  return hits.map(({ item }) => item);
}
