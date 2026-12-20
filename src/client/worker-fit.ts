/**
 * The fit decision for the one-line worker name on a card.
 *
 * A truncated name shows its start plus an ellipsis, so how many letters
 * really show depends on the ellipsis width in the rendered font and on the
 * fractional box width: assuming a round ellipsis width lets the letter
 * count overstate what paints, and a long name can collapse to a single
 * letter while the check still thinks two fit. Every width here is the
 * measured fractional pixel width, and the readable floor is the same
 * 3.5rem the wrapped grid reserves for the name.
 */

/** The readable name floor in rem: the wrapped grid's name minimum. */
export const NAME_FLOOR_REM = 3.5;
/** The one-line name cap in rem from the worker-line CSS. */
export const NAME_CAP_REM = 8;
/** A truncated name showing fewer letters than this always wraps. */
const MIN_VISIBLE_LETTERS = 2;
/** Ellipsis width assumed only when no canvas measurement is available at all. */
const FALLBACK_ELLIPSIS_PX = 8;

export interface NameFit {
  /** Fractional rendered width of the name box. */
  boxWidthPx: number;
  /** Fractional rendered width of the whole name text. */
  textWidthPx: number;
  /** Measured width of the ellipsis glyph in the name font. */
  ellipsisWidthPx: number;
  /** Root font size in px, for the rem floor and cap. */
  rootFontPx: number;
  /** Fractional rendered width of the first `count` name characters. */
  widthOfPrefix: (count: number) => number;
  /** Total name characters. */
  totalChars: number;
}

/** How many leading name characters fit the box once the measured ellipsis is reserved, by range. */
export function visibleNameLetters(fit: NameFit): number {
  let lo = 0;
  let hi = fit.totalChars;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fit.widthOfPrefix(mid) + fit.ellipsisWidthPx <= fit.boxWidthPx) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Whether the one-line layout truncates the agent name below the readable
 * floor: fewer than two visible letters always wraps, and a long name (past
 * the 8rem cap) wraps whenever its rendered visible width — the letters
 * that fit plus the measured ellipsis — falls below the 3.5rem floor.
 * Short names that fit, even truncated at two letters as before, stay on
 * one line exactly as they did.
 */
export function nameBelowFloor(fit: NameFit): boolean {
  const { boxWidthPx, textWidthPx, ellipsisWidthPx, rootFontPx } = fit;
  if (!Number.isFinite(boxWidthPx) || !Number.isFinite(textWidthPx) || boxWidthPx <= 0)
    return false;
  if (textWidthPx <= boxWidthPx + 1) return false;
  const visible = visibleNameLetters(fit);
  if (visible < MIN_VISIBLE_LETTERS) return true;
  if (!Number.isFinite(rootFontPx) || rootFontPx <= 0) return false;
  if (textWidthPx <= NAME_CAP_REM * rootFontPx) return false;
  const visibleWidthPx = fit.widthOfPrefix(visible) + ellipsisWidthPx;
  return visibleWidthPx < NAME_FLOOR_REM * rootFontPx;
}

/**
 * Measures the ellipsis glyph width per rendered font and caches it by the
 * font string. Callers clear the cache when fonts finish loading, because
 * the same computed font string can gain different glyph metrics once a
 * webfont arrives; a plain resize does not change the computed font, so it
 * needs no invalidation.
 */
export function createEllipsisMeasurer(measure: (font: string) => number) {
  const cache = new Map<string, number>();
  return {
    widthFor(font: string): number {
      const cached = cache.get(font);
      if (cached !== undefined) return cached;
      const measured = measure(font);
      const width = Number.isFinite(measured) && measured > 0 ? measured : FALLBACK_ELLIPSIS_PX;
      cache.set(font, width);
      return width;
    },
    clear() {
      cache.clear();
    },
  };
}
