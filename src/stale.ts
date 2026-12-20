import { type Item, isSnoozed, type Status, waitState } from "./board";

/** How long, in days, an open card may sit still before it counts as stale, when nothing is stored. */
export const DEFAULT_STALE_DAYS = 7;

/** The browser-only key the chosen day count is stored under. */
export const STALE_DAYS_KEY = "orca-board:stale-days";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The cards the stale view can surface: still open, and not already asking for you. */
const STALE_STATUSES: readonly Status[] = ["in_progress", "waiting", "planned"];

/**
 * Reads a stored day count. Nothing stored, an empty value, or anything that is not a
 * whole number of 0 or more reads as the default, so a broken stored value can never
 * wedge the view. A stored 0 is kept as 0: that is the off switch, not a broken value.
 */
export function parseStaleDays(value: string | null): number {
  if (value === null || value.trim() === "") return DEFAULT_STALE_DAYS;
  const days = Number(value.trim());
  return Number.isSafeInteger(days) && days >= 0 ? days : DEFAULT_STALE_DAYS;
}

/**
 * Reads the day count typed into the stale view's control. Only a whole number of 0 or
 * more counts; anything else (blank included) is null, meaning "keep the current
 * setting", so a half-typed value never silently turns the view off or on.
 */
export function parseStaleDaysInput(value: string): number | null {
  if (value.trim() === "") return null;
  const days = Number(value.trim());
  return Number.isSafeInteger(days) && days >= 0 ? days : null;
}

/**
 * One stale card and the evidence that qualifies it. `lastActivityAt` is the card's own
 * last change time (`changedAt`, from the list reply's last activity, update, or
 * creation time, in that order). `snoozeReturnAt` is a snooze return time that is
 * already past, or null. `snoozeReturnUsed` is true when that past return is later
 * than the last change, so it is the later of the two that lastMovementAt carries:
 * a card snoozed until two days ago has only been due back for two days, however old
 * its last change is.
 */
export interface StaleEntry {
  item: Item;
  lastActivityAt: number;
  snoozeReturnAt: number | null;
  snoozeReturnUsed: boolean;
  lastMovementAt: number;
}

type PrRef = { state?: string | null } | null | undefined;

/**
 * Whether a linked pull request keeps its card out of the stale list. The list reply
 * carries the PR state word (`open` in the fixture; the detail reader shows the same
 * word), so a merged or closed PR proves the work finished and never excludes. An
 * open or draft PR excludes, and so does a linked PR whose state the load did not
 * carry or did not name in a known way: without proof it finished, the card stays
 * reachable through its PR instead of surfacing here.
 */
function prExcludes(pr: PrRef): boolean {
  if (!pr) return false;
  const state = pr.state?.trim().toLowerCase().replaceAll("-", "_") ?? "";
  return state !== "merged" && state !== "closed";
}

/** Whether any pull request linked to the card, directly or through a worker, excludes it. */
function hasExcludingPr(item: Item): boolean {
  if (prExcludes(item.pr)) return true;
  return (item.workers ?? []).some((worker) => prExcludes(worker.pr));
}

/** Whether a live worker is on the card: a worker still running, and no other state. */
function hasLiveWorker(item: Item): boolean {
  return (item.workers ?? []).some((worker) => worker.state === "running");
}

/**
 * The stale cards among `items`: open work that has not moved for strictly more than
 * `days` days at `now`, most stale first.
 *
 * Movement is judged from the fields the board load already carries. The last movement
 * is the later of the card's last change time and a snooze return already past (see
 * StaleEntry); a card with neither a usable change time nor a past return gives no
 * evidence of age and never qualifies. A day count of 0 (or any non-positive or
 * non-finite value) disables the view: no card qualifies, whatever the items say.
 *
 * Any one of these excludes a card outright, however old it is: a worker still
 * running, an active wait (in the board's own waitState reading, so a wait with no
 * note, start, or wake linked reads as ended and does not exclude), an open or draft
 * pull request (see prExcludes), a Needs you status, or a snooze whose return is
 * still in the future. Finished, failed, unknown, and self workers, ended waits, and
 * merged or closed or absent pull requests exclude nothing. Closed cards (Done and
 * Canceled) never qualify: their work stopped because it finished, not because it
 * was forgotten. A repeated id keeps its first copy, the same rule the page merge
 * uses, and ties in age break by item id so the order never depends on input order.
 */
export function staleEntries(
  items: readonly Item[],
  options: { now: number; days: number },
): StaleEntry[] {
  const { now, days } = options;
  if (!Number.isFinite(days) || days <= 0) return [];
  const cutoffMs = days * DAY_MS;
  const seen = new Set<string>();
  const entries: StaleEntry[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (!STALE_STATUSES.includes(item.status)) continue;
    if (isSnoozed(item, now)) continue;
    if (hasLiveWorker(item)) continue;
    if (waitState(item.wait) !== "no_active_wait") continue;
    if (hasExcludingPr(item)) continue;
    const snoozeReturnAt =
      item.snoozedUntil !== null && item.snoozedUntil <= now ? item.snoozedUntil : null;
    const lastMovementAt = Math.max(item.changedAt || 0, snoozeReturnAt ?? 0);
    if (lastMovementAt <= 0) continue;
    if (now - lastMovementAt <= cutoffMs) continue;
    entries.push({
      item,
      lastActivityAt: item.changedAt,
      snoozeReturnAt,
      snoozeReturnUsed: snoozeReturnAt !== null && snoozeReturnAt > item.changedAt,
      lastMovementAt,
    });
  }
  entries.sort((a, b) => {
    const byAge = a.lastMovementAt - b.lastMovementAt;
    return byAge !== 0 ? byAge : a.item.id.localeCompare(b.item.id);
  });
  return entries;
}
