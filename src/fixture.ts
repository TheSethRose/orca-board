import { countSkipped, mergePages, ParseError, parsePage, readWarning } from "./board";
import type { ReadResult } from "./orca";

/** Anchor for the fixture's timestamps: the newest change in the file reads as this long ago. */
const NEWEST_AGE_MS = 4 * 60_000;

/**
 * Reads a fixture file: a JSON array of `orca bot item list --json` pages. Times shift so the
 * newest change is a few minutes before `now`, which keeps the 24-hour Done window meaningful.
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
      // 0 means the fixture carried no creation time; shifting it would invent one.
      createdAt: item.createdAt === 0 ? 0 : item.createdAt + shift,
      closedAt: item.closedAt === null ? null : item.closedAt + shift,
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
