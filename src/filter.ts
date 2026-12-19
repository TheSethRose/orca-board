/** Value of the All chip. */
export const ALL_BOTS = "*";

/** Trims names and drops blanks and repeats, keeping first-seen order. */
function cleanNames(names: unknown[]): string[] {
  const out = names
    .filter((name): name is string => typeof name === "string")
    .map((name) => name.trim())
    .filter(Boolean);
  return [...new Set(out)];
}

/** Reads the bot filter from a URL query string (`?bot=A,B`, or the old `?bot=A`). */
export function parseBotParam(search: string): string[] | null {
  const value = new URLSearchParams(search).get("bot");
  const names = value === null ? [] : cleanNames(value.split(","));
  return names.length ? names : null;
}

/** Reads the bot filter saved in localStorage (a JSON list). Null when nothing usable is saved. */
export function parseStoredBots(raw: string | null): string[] | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return Array.isArray(value) ? cleanNames(value) : null;
}

/** The bot filter to start with: the URL wins, then the saved choice, else every bot. */
export function initialBots(search: string, stored: string | null): string[] {
  return parseBotParam(search) ?? parseStoredBots(stored) ?? [];
}

/** Returns `search` with `?bot=A,B` set to the given bots, or removed when the list is empty. */
export function withBotParam(search: string, bots: readonly string[]): string {
  const params = new URLSearchParams(search);
  params.delete("bot");
  if (bots.length) params.set("bot", bots.join(","));
  const query = params.toString().replaceAll("%2C", ",");
  return query ? `?${query}` : "";
}

/**
 * Turns the chip group's pressed values into the bot choice. `previous` is the choice the chips
 * showed before the press, so a newly pressed All clears it.
 */
export function chipsToBots(previous: readonly string[], pressed: readonly string[]): string[] {
  const allPressed = pressed.includes(ALL_BOTS);
  if (allPressed && previous.length > 0) return [];
  return pressed.filter((name) => name !== ALL_BOTS);
}
