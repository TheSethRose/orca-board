import { describe, expect, test } from "bun:test";
import { focusTarget } from "../src/focus";

const spot = { id: "a", control: "open", column: "in_progress" } as const;

describe("focusTarget", () => {
  test("returns to the same control on the same card, even in a new column", () => {
    expect(focusTarget(spot, { column: "done", controls: ["pr", "open"] })).toEqual({
      card: "a",
      control: "open",
    });
  });

  test("returns to the answer box when it has focus", () => {
    expect(
      focusTarget(
        { id: "a", control: "answer", column: "needs_you" },
        { column: "needs_you", controls: ["open", "answer"] },
      ),
    ).toEqual({ card: "a", control: "answer" });
  });

  test("returns to the copy button when it has focus", () => {
    expect(
      focusTarget(
        { id: "a", control: "copy", column: "waiting" },
        { column: "waiting", controls: ["open", "copy"] },
      ),
    ).toEqual({ card: "a", control: "copy" });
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
