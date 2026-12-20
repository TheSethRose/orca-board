import { type Item, itemLabel, relativeTime, validTime } from "./board";

/** Shown in the search panel before anything is typed. */
export const SEARCH_EMPTY_HINT = "Type a title word, item number, bot name, or PR number.";

/** Shown in the search panel when a typed query matches nothing. */
export const SEARCH_NO_MATCH = "No items match that search.";

/** Shown in the search panel for a lone `#`, before any digit follows it. */
export const SEARCH_INCOMPLETE_NUMBER = "Keep typing the number.";

/** Whether the item has finished: Done or Canceled, the statuses the board columns never keep showing forever. */
export function isFinished(item: Pick<Item, "status">): boolean {
  return item.status === "done" || item.status === "canceled";
}

/**
 * When a finished item closed, from its `closedAt` finish time only. The last
 * activity time is never used here: it is not a close time, so a finished item
 * with no `closedAt` has no evidenced close time. Null for open items and for
 * finished items with no usable finish time.
 */
export function closeTimeOf(item: Pick<Item, "status" | "closedAt">): number | null {
  if (!isFinished(item)) return null;
  return validTime(item.closedAt);
}

/**
 * The close line a search result shows for a finished item, like
 * "Closed 3d ago", or null when no close time is evidenced in the loaded
 * data. Only the finish time belongs in a row; the close note is read from
 * the item details on open, where the detail reply carries it.
 */
export function closeSummary(
  item: Pick<Item, "status" | "closedAt">,
  now: number = Date.now(),
): string | null {
  if (!isFinished(item)) return null;
  const at = closeTimeOf(item);
  return at === null ? null : `Closed ${relativeTime(at, now)}`;
}

const BARE_NUMBER = /^#?\s*(\d+)$/;
const PR_NUMBER = /^(?:pr|pull request)\s*#?\s*(\d+)$/i;

/** A parsed pure number query: a valid equality target, or an invalid number that matches nothing. */
type NumberQuery = { number: number; prOnly: boolean } | "invalid";

/**
 * Parses a query that is only a number: bare digits with an optional `#` match
 * an item number or a PR number, while a PR reference like "PR #214" names a
 * PR number only. Numeric syntax with an unusable value (zero, or beyond the
 * safe integer range) parses as invalid, never as a text query. Null when the
 * query has no numeric syntax at all.
 */
function exactNumber(query: string): NumberQuery | null {
  const prMatch = PR_NUMBER.exec(query);
  const match = prMatch ?? BARE_NUMBER.exec(query);
  if (!match?.[1]) return null;
  const core = match[1].replace(/^0+/, "");
  if (core === "" || core.length > 16) return "invalid";
  const number = Number(core);
  if (!Number.isSafeInteger(number) || number <= 0) return "invalid";
  return { number, prOnly: prMatch !== null };
}

function numberMatches(item: Item, exact: { number: number; prOnly: boolean }): boolean {
  if (exact.prOnly) return item.pr?.number === exact.number;
  return item.number === exact.number || item.pr?.number === exact.number;
}

/**
 * Searches the loaded items by title text, item number (bare or with `#`),
 * owning bot name, qualified bot-and-number label, or pull request reference,
 * case-insensitively. A query that is only a number (digits with an optional
 * `#`, surrounding spaces ignored) matches by equality only: that item number
 * or that pull request number, never a number containing the digits, and
 * never as text inside a title or label. A PR-prefixed query matches the pull
 * request number only. A numeric query with an unusable value (zero, or
 * beyond the safe integer range) matches nothing at all, never title text.
 * Every other query, mixed ones like "106 migrate" included, matches as
 * plain text: the whole query as typed must appear in the title, the bot
 * name, or the bot-and-number label.
 *
 * The list is the board's full loaded list, before the bot filter, hidden
 * bots or columns, the 24-hour Done window, or a Done clear hide anything, so
 * finished work is found wherever the board stopped showing it. Exact number
 * matches come first, then newest change first. An empty query, and a lone
 * "#" with no digit yet, match nothing.
 */
export function searchItems(items: readonly Item[], query: string): Item[] {
  const text = query.trim();
  if (!text) return [];
  // A lone "#" is a number still being typed, never a search that matches all.
  if (text === "#") return [];
  const lower = text.toLowerCase();
  const exact = exactNumber(text);
  if (exact === "invalid") return [];
  const seen = new Set<string>();
  const hits: { item: Item; exact: boolean }[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const isExact = exact !== null && numberMatches(item, exact);
    // A pure number query never falls through to text matching: "106" must not
    // substring-match item 1060, a label like "atlas #1060", or a title word.
    const label = itemLabel(item);
    const textHit =
      exact === null &&
      (item.title.toLowerCase().includes(lower) ||
        item.owner.toLowerCase().includes(lower) ||
        label?.toLowerCase().includes(lower) === true);
    if (isExact || textHit) hits.push({ item, exact: isExact });
  }
  hits.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.item.changedAt !== b.item.changedAt) return b.item.changedAt - a.item.changedAt;
    return a.item.id.localeCompare(b.item.id);
  });
  return hits.map(({ item }) => item);
}
