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
 * One stale card and the evidence that qualifies it. `lastActivityAt` is the card's
 * genuine last activity time from the load (0 when the load carried none and only a
 * snooze return qualifies the card). It is never the creation fallback behind
 * `changedAt`: a card whose only time is its creation time has no genuine activity
 * evidence (see staleEntries). `snoozeReturnAt` is a snooze return time that is
 * already past, or null. `snoozeReturnUsed` is true when that past return is later
 * than the genuine activity, so it is the later of the two that lastMovementAt
 * carries: a card snoozed until two days ago has only been due back for two days,
 * however old its last activity is.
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
 * Whether one linked pull request keeps its card out of the stale list. The list reply
 * carries the PR state word (`open` in the fixture; the detail reader shows the same
 * word), so a merged or closed PR proves that PR finished and never excludes. An
 * open or draft PR excludes, and so does a linked PR whose state the load did not
 * carry or did not name in a known way: without proof it finished, the card stays
 * reachable through its PR instead of surfacing here.
 */
function prExcludes(pr: PrRef): boolean {
  if (!pr) return false;
  const state = pr.state?.trim().toLowerCase().replaceAll("-", "_") ?? "";
  return state !== "merged" && state !== "closed";
}

/**
 * Whether any pull request linked to the card excludes it. Every linked PR counts,
 * in either order: later entries in the load's PR list and PRs linked through
 * workers are judged the same as the card's first PR, so a finished first PR can
 * never hide a still-open later one. Through a worker, every distinct PR across
 * all of its dispatches counts (see WorkerSummary.prs), so a closed PR on the
 * latest retry never hides a distinct open PR an older dispatch linked. Only
 * when every linked PR is merged or closed (or there are none) does this pass,
 * and a linked PR with no state carried counts as not finished wherever it sits.
 *
 * Mentions of one PR URL collapse to the latest mention, across the item's own
 * links first and then each worker's PRs in order: a PR closed early and
 * reopened later excludes at its reopened state, and one open early and closed
 * later does not.
 */
function hasExcludingPr(item: Item): boolean {
  type LinkedPr = NonNullable<Item["pr"]>;
  const byUrl = new Map<string, LinkedPr>();
  const mention = (pr: LinkedPr | null | undefined) => {
    if (pr) byUrl.set(pr.url, pr);
  };
  // The item list already carries the latest state per URL from the load; the
  // first-PR fallback covers shapes built without one.
  for (const pr of item.prs ?? []) mention(pr);
  if (!item.prs) mention(item.pr);
  for (const worker of item.workers ?? []) {
    for (const pr of worker.prs ?? []) mention(pr);
    mention(worker.pr);
  }
  return [...byUrl.values()].some((pr) => prExcludes(pr));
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
 * is the later of the card's genuine last activity (`lastActivityAt` on the loaded
 * item) and a snooze return already past (see StaleEntry). A card with no genuine
 * activity evidence never qualifies on age alone: that counts cards whose only time
 * is their creation time (the load's `changedAt` falls back to creation for display,
 * and that fallback is never stale evidence here), and cards built without a load
 * carry no such field at all. A past snooze return is genuine evidence of its own,
 * so a creation-only card can still qualify through a return already past. A day
 * count of 0 (or any non-positive or non-finite value) disables the view: no card
 * qualifies, whatever the items say.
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
    // Genuine activity only. An absent field (built without a load) and a null field
    // (the reply carried no activity time) both read as no evidence here, never as
    // the creation fallback behind changedAt.
    const genuine = item.lastActivityAt ?? null;
    const activityAt = genuine !== null && genuine > 0 ? genuine : 0;
    const lastMovementAt = Math.max(activityAt, snoozeReturnAt ?? 0);
    if (lastMovementAt <= 0) continue;
    if (now - lastMovementAt <= cutoffMs) continue;
    entries.push({
      item,
      lastActivityAt: activityAt,
      snoozeReturnAt,
      snoozeReturnUsed: snoozeReturnAt !== null && snoozeReturnAt > activityAt,
      lastMovementAt,
    });
  }
  entries.sort((a, b) => {
    const byAge = a.lastMovementAt - b.lastMovementAt;
    return byAge !== 0 ? byAge : a.item.id.localeCompare(b.item.id);
  });
  return entries;
}
