import { type Item, itemLabel } from "./board";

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
 * Whether one card stays visible while the board search box holds `query`.
 * The filter only ever runs over the cards the other board filters already
 * show, so a finished card outside the visible window is never in scope.
 *
 * An empty or blank query matches every card: clearing the box restores
 * exactly what the other filters show. Any other query matches by title
 * text, owning bot name, or the qualified bot-and-number label,
 * case-insensitively, with the whole query as typed as one substring. A
 * query that is only a number (digits with an optional `#`, surrounding
 * spaces ignored) matches by equality only: that item number or that pull
 * request number, never a number containing the digits, and never as text
 * inside a title or label. A PR-prefixed query matches the pull request
 * number only. A lone `#` and an unusable numeric value (zero, or beyond
 * the safe integer range) match nothing at all, never title text.
 */
export function matchesSearch(item: Item, query: string): boolean {
  const text = query.trim();
  if (!text) return true;
  // A lone "#" is a number still being typed, never a search that matches all.
  if (text === "#") return false;
  const exact = exactNumber(text);
  if (exact === "invalid") return false;
  if (exact !== null) return numberMatches(item, exact);
  const lower = text.toLowerCase();
  const label = itemLabel(item);
  return (
    item.title.toLowerCase().includes(lower) ||
    item.owner.toLowerCase().includes(lower) ||
    label?.toLowerCase().includes(lower) === true
  );
}
