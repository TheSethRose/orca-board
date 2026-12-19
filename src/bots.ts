/** One or two letters for a bot's avatar: the first letter of up to two words. */
export function botInitials(name: string): string {
  const words = name
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (words.length === 0) return "?";
  return words
    .slice(0, 2)
    .map((word) => (word.codePointAt(0) ? String.fromCodePoint(word.codePointAt(0) as number) : ""))
    .join("")
    .toUpperCase();
}

/** Hues far enough apart to tell avatars apart at a glance. */
export const AVATAR_HUES = [15, 45, 75, 105, 135, 165, 195, 225, 255, 285, 315, 345] as const;

/** A stable hue for a bot's avatar color, picked from AVATAR_HUES. */
export function botHue(name: string): number {
  let hash = 2166136261;
  for (const char of name) {
    hash ^= char.codePointAt(0) as number;
    hash = Math.imul(hash, 16777619);
  }
  return AVATAR_HUES[(hash >>> 0) % AVATAR_HUES.length] as number;
}
