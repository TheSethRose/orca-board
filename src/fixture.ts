import { countSkipped, mergePages, ParseError, parsePage, readWarning } from "./board";
import type { ReadResult } from "./orca";

/** Anchor for the fixture's timestamps: the newest change in the file reads as this long ago. */
const NEWEST_AGE_MS = 4 * 60_000;

/**
 * Snooze deadlines already fixed by an earlier load in this server run, keyed by item id
 * and the raw return time in the fixture. The first load shifts a deadline like every
 * other time; later loads reuse that fixed time, so an unchanged fixture snooze really
 * expires as time passes instead of staying the same distance away on every refresh.
 * A restart recomputes them. A changed raw time is a new deadline and fixes on its load.
 */
const fixedSnoozeDeadlines = new Map<string, number>();

function stableSnoozedUntil(item: { id: string; snoozedUntil: number | null }, shift: number) {
  if (item.snoozedUntil === null) return null;
  const key = `${item.id}:${item.snoozedUntil}`;
  const fixed = fixedSnoozeDeadlines.get(key);
  if (fixed !== undefined) return fixed;
  const deadline = item.snoozedUntil + shift;
  fixedSnoozeDeadlines.set(key, deadline);
  return deadline;
}

/**
 * Reads a fixture file: a JSON array of `orca bot item list --json` pages. Times shift so the
 * newest change is a few minutes before `now`, which keeps the 24-hour Done window meaningful.
 * Snooze return times are the exception: each one fixes on its first load (see above).
 */
export function readFixture(text: string, now: number): ReadResult {
  let pages: unknown;
  try {
    pages = JSON.parse(text);
  } catch {
    throw new ParseError("The fixture file is not JSON.");
  }
  if (!Array.isArray(pages)) throw new ParseError("The fixture must be an array of CLI pages.");
  const parsed = pages.map((page) => parsePage(JSON.stringify(page)));
  const items = mergePages(parsed);
  const newest = Math.max(0, ...items.map((item) => item.changedAt));
  const shift = now - NEWEST_AGE_MS - newest;
  const shiftTime = (at: number | null) => (at === null ? null : at + shift);
  return {
    items: items.map((item) => ({
      ...item,
      changedAt: item.changedAt + shift,
      // Genuine activity shifts with the card like every other time; null (or a
      // shape built without a load) stays as it was, so no evidence is invented.
      lastActivityAt: item.lastActivityAt ? item.lastActivityAt + shift : item.lastActivityAt,
      // 0 means the fixture carried no creation time; shifting it would invent one.
      createdAt: item.createdAt === 0 ? 0 : item.createdAt + shift,
      closedAt: item.closedAt === null ? null : item.closedAt + shift,
      snoozedUntil: stableSnoozedUntil(item, shift),
      wait:
        item.wait === null
          ? null
          : {
              ...item.wait,
              startedAt: item.wait.startedAt === null ? null : item.wait.startedAt + shift,
              automations: item.wait.automations.map((automation) => ({
                ...automation,
                wakesAt: automation.wakesAt === null ? null : automation.wakesAt + shift,
              })),
            },
      workers:
        item.workers?.map((worker) => ({
          ...worker,
          startedAt: shiftTime(worker.startedAt),
          settledAt: shiftTime(worker.settledAt),
          noteAt: shiftTime(worker.noteAt),
        })) ?? null,
    })),
    warning: readWarning(countSkipped(parsed)),
  };
}
