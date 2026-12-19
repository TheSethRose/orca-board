import { relativeTime, validTime } from "./board";

export { validTime };

/** Relative label for a card time, or a dash when the time is missing or broken. */
export function timeLabel(value: unknown, now: number): string {
  const ms = validTime(value);
  return ms === null ? "–" : relativeTime(ms, now);
}

/** Ms to wait before the next poll so polls start `interval` apart, however long a poll took. */
export function nextPollDelay(startedAt: number, now: number, interval: number): number {
  const elapsed = now - startedAt;
  if (elapsed < 0) return interval;
  return Math.max(0, interval - elapsed);
}
