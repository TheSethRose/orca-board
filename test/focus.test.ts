import { describe, expect, test } from "bun:test";
import { focusTarget } from "../src/focus";

const spot = { id: "a", control: "done-toggle", column: "in_progress" } as const;

describe("focusTarget", () => {
  test("returns to the same control on the same card, even in a new column", () => {
    expect(focusTarget(spot, { column: "done", controls: ["pr", "done-toggle"] })).toEqual({
      card: "a",
      control: "done-toggle",
    });
  });

  test("uses the card's other control when the focused one is gone", () => {
    expect(focusTarget(spot, { column: "in_progress", controls: ["pr"] })).toEqual({
      card: "a",
      control: "pr",
    });
  });

  test("goes to the card's column when the card has no controls left", () => {
    expect(focusTarget(spot, { column: "waiting", controls: [] })).toEqual({ column: "waiting" });
  });

  test("goes to the old column when the card is gone", () => {
    expect(focusTarget(spot, null)).toEqual({ column: "in_progress" });
  });
});
