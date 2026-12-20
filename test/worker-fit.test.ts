import { describe, expect, test } from "bun:test";
import {
  createEllipsisMeasurer,
  NAME_CAP_REM,
  NAME_FLOOR_REM,
  type NameFit,
  nameBelowFloor,
  visibleNameLetters,
} from "../src/client/worker-fit";

/** A NameFit whose prefix widths are the running sums of the given per-letter widths. */
function fitWith(letterWidths: number[], overrides: Partial<NameFit> = {}): NameFit {
  const sums = [0];
  for (const width of letterWidths) sums.push((sums[sums.length - 1] ?? 0) + width);
  return {
    boxWidthPx: 60,
    textWidthPx: sums[sums.length - 1] ?? 0,
    ellipsisWidthPx: 12,
    rootFontPx: 15,
    widthOfPrefix: (count: number) => sums[count] ?? 0,
    totalChars: letterWidths.length,
    ...overrides,
  };
}

describe("visibleNameLetters with the measured ellipsis", () => {
  test("the 1386px WWW case fits one letter, not two", () => {
    // Eight wide letters at 11px: the old assumed 8px ellipsis let two
    // letters (22px) fit a 31.5px box; the measured 12px ellipsis does not.
    const fit = fitWith(Array(8).fill(11), { boxWidthPx: 31.5 });
    expect(visibleNameLetters(fit)).toBe(1);
    expect(nameBelowFloor(fit)).toBe(true);
  });

  test("a fractional box decides at the exact pixel boundary", () => {
    const letters = Array(8).fill(10);
    expect(visibleNameLetters(fitWith(letters, { boxWidthPx: 31.9 }))).toBe(1);
    expect(visibleNameLetters(fitWith(letters, { boxWidthPx: 32 }))).toBe(2);
    // Two visible letters of a short name stay on one line, as before.
    expect(nameBelowFloor(fitWith(letters, { boxWidthPx: 31.9 }))).toBe(true);
    expect(nameBelowFloor(fitWith(letters, { boxWidthPx: 32 }))).toBe(false);
  });

  test("an untruncated name never needs the ellipsis reserve", () => {
    const fit = fitWith(Array(8).fill(11), { boxWidthPx: 88 });
    expect(nameBelowFloor(fit)).toBe(false);
  });

  test("unusable measurements never wrap", () => {
    const fit = fitWith(Array(8).fill(11), { boxWidthPx: Number.NaN });
    expect(nameBelowFloor(fit)).toBe(false);
    expect(nameBelowFloor(fitWith(Array(8).fill(11), { boxWidthPx: 0 }))).toBe(false);
    expect(nameBelowFloor(fitWith([], { boxWidthPx: 30 }))).toBe(false);
  });
});

describe("nameBelowFloor readable floor", () => {
  const floorPx = NAME_FLOOR_REM * 15;
  const capPx = NAME_CAP_REM * 15;

  test("a long name below the rendered floor wraps even when its box clears the floor", () => {
    // Twenty wide letters past the cap: a 54px box clears the 52.5px floor
    // as a box, yet three letters plus the measured ellipsis render only
    // 45px wide, below the floor.
    const letters = Array(20).fill(11);
    const fit = fitWith(letters, { boxWidthPx: 54 });
    expect(fit.textWidthPx).toBeGreaterThan(capPx);
    expect(visibleNameLetters(fit)).toBe(3);
    expect(nameBelowFloor(fit)).toBe(true);
  });

  test("a long name at or past the rendered floor stays on one line", () => {
    const letters = Array(20).fill(11);
    // Four letters plus the ellipsis render 56px, past the 52.5px floor.
    expect(visibleNameLetters(fitWith(letters, { boxWidthPx: 60 }))).toBe(4);
    expect(nameBelowFloor(fitWith(letters, { boxWidthPx: 60 }))).toBe(false);
    expect(nameBelowFloor(fitWith(letters, { boxWidthPx: 200 }))).toBe(false);
  });

  test("the floor is the wrapped grid floor in fractional pixels", () => {
    const letters = Array(20).fill(11);
    // Just under a four-letter fit the visible width is the three-letter
    // 45px, below the floor; the wrap flips once, at the fit boundary.
    expect(nameBelowFloor(fitWith(letters, { boxWidthPx: floorPx + 3 }))).toBe(true);
    expect(nameBelowFloor(fitWith(letters, { boxWidthPx: 56 }))).toBe(false);
  });

  test("an ordinary short name truncated at several letters stays on one line", () => {
    // "opencode"-shaped widths, squeezed: four letters plus the ellipsis
    // render 36px, below the floor, but the name is past neither cap nor
    // the two-letter minimum, so the one-line shape is unchanged.
    const opencode = [7, 7, 6, 6, 6, 6, 6, 6];
    const fit = fitWith(opencode, { boxWidthPx: 40, ellipsisWidthPx: 10 });
    expect(visibleNameLetters(fit)).toBe(4);
    expect(nameBelowFloor(fit)).toBe(false);
  });

  test("no oscillation across the wrap threshold", () => {
    // Widening the box never turns the wrap back on once it has turned off,
    // for both a very long name and a cap-crossing name.
    for (const letters of [Array(8).fill(11), Array(20).fill(11), Array(20).fill(6)]) {
      let unwrapped = false;
      for (let box = 20; box <= 240; box += 0.25) {
        const now = nameBelowFloor(fitWith(letters, { boxWidthPx: box }));
        if (unwrapped) expect(now).toBe(false);
        if (!now) unwrapped = true;
      }
      expect(unwrapped).toBe(true);
    }
  });
});

describe("createEllipsisMeasurer", () => {
  test("measures once per font and reuses the cache", () => {
    let calls = 0;
    const measurer = createEllipsisMeasurer(() => {
      calls += 1;
      return 12;
    });
    expect(measurer.widthFor("600 13px sans-serif")).toBe(12);
    expect(measurer.widthFor("600 13px sans-serif")).toBe(12);
    expect(calls).toBe(1);
    expect(measurer.widthFor("400 13px sans-serif")).toBe(12);
    expect(calls).toBe(2);
  });

  test("clearing the cache remeasures, as font loading requires", () => {
    let calls = 0;
    const widths = [8, 12];
    const measurer = createEllipsisMeasurer(() => widths[calls++] ?? 12);
    expect(measurer.widthFor("600 13px sans-serif")).toBe(8);
    measurer.clear();
    expect(measurer.widthFor("600 13px sans-serif")).toBe(12);
    expect(calls).toBe(2);
  });

  test("a failed measurement falls back instead of poisoning the decision", () => {
    const measurer = createEllipsisMeasurer(() => 0);
    expect(measurer.widthFor("600 13px sans-serif")).toBe(8);
    const nanMeasurer = createEllipsisMeasurer(() => Number.NaN);
    expect(nanMeasurer.widthFor("600 13px sans-serif")).toBe(8);
  });
});
