import { describe, expect, test } from "bun:test";
import { nextPollDelay, timeLabel, validTime } from "../src/timing";

describe("validTime", () => {
  test.each([
    [1_800_000_000_000, 1_800_000_000_000],
    [0, null],
    [-5, null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    [9e15, null],
    ["1800000000000", null],
    [undefined, null],
    [null, null],
  ])("%p -> %p", (input, expected) => {
    expect(validTime(input)).toBe(expected);
  });
});

describe("timeLabel", () => {
  const now = 1_800_000_000_000;
  test("reads a valid time as relative", () => {
    expect(timeLabel(now - 5 * 60_000, now)).toBe("5m ago");
  });

  test("shows a dash for a missing or broken time, never NaN", () => {
    for (const bad of [0, Number.NaN, undefined, "x", 9e15]) {
      expect(timeLabel(bad, now)).toBe("–");
    }
  });
});

describe("nextPollDelay", () => {
  test("waits the full interval after a fast poll", () => {
    expect(nextPollDelay(1_000, 1_000, 12_000)).toBe(12_000);
  });

  test("counts a slow response against the interval", () => {
    expect(nextPollDelay(1_000, 5_000, 12_000)).toBe(8_000);
  });

  test("polls right away when the response took longer than the interval", () => {
    expect(nextPollDelay(1_000, 20_000, 12_000)).toBe(0);
  });

  test("never waits longer than the interval if the clock moves back", () => {
    expect(nextPollDelay(10_000, 4_000, 12_000)).toBe(12_000);
  });
});
