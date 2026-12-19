import { describe, expect, test } from "bun:test";
import { AVATAR_HUES, botHue, botInitials } from "../src/bots";

describe("botInitials", () => {
  test.each([
    ["atlas", "A"],
    ["code-review", "CR"],
    ["night_owl bot", "NO"],
    ["  quill ", "Q"],
    ["9lives", "9"],
    ["", "?"],
    ["éclair", "É"],
  ])("%p -> %p", (name, expected) => {
    expect(botInitials(name)).toBe(expected);
  });
});

describe("botHue", () => {
  test("is stable for the same name", () => {
    expect(botHue("atlas")).toBe(botHue("atlas"));
  });

  test("always comes from the avatar palette", () => {
    for (const name of ["atlas", "nova", "quill", "ember", "", "a-very-long-bot-name"]) {
      expect(AVATAR_HUES).toContain(botHue(name) as (typeof AVATAR_HUES)[number]);
    }
  });

  test("palette hues are at least 30 degrees apart", () => {
    const sorted = [...AVATAR_HUES].sort((a, b) => a - b);
    const gaps = sorted.map(
      (h, i) => ((sorted[(i + 1) % sorted.length] as number) - h + 360) % 360,
    );
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(30);
  });

  test("spreads the fixture bots across different hues", () => {
    const hues = ["atlas", "nova", "quill", "ember"].map(botHue);
    expect(new Set(hues).size).toBe(4);
  });
});
