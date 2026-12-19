import { relativeTime } from "./board";

/** Largest time a JS Date can hold, in ms. */
const MAX_DATE_MS = 8.64e15;

/** Returns the time as ms when it is a real, positive date; otherwise null. */
export function validTime(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value <= 0 || value > MAX_DATE_MS) return null;
  return value;
}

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
