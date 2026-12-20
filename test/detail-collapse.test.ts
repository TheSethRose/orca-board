import { afterAll, describe, expect, test } from "bun:test";

// src/client/detail.ts reads its dialog elements at import time. Give it inert
// stand-ins first, then exercise only the pure clamp helpers it exports; the
// measured-DOM half is covered by the fixture browser check, not here.
const globals = globalThis as { document?: unknown };
const previousDocument = globals.document;
const fakeElement = () => ({
  innerHTML: "",
  addEventListener: () => {},
  setAttribute: () => {},
});
globals.document = { getElementById: () => fakeElement() };

const {
  COMMENT_MAX_LINES,
  commentIsLong,
  commentKey,
  commentToggleLabel,
  isCommentExpanded,
  setCommentExpanded,
} = await import("../src/client/detail");

afterAll(() => {
  globals.document = previousDocument;
});

describe("commentIsLong", () => {
  const line = 20;

  test("the clamp budget is three rendered lines", () => {
    expect(COMMENT_MAX_LINES).toBe(3);
  });

  test("one, two and exactly three lines stay short", () => {
    expect(commentIsLong(line, line)).toBe(false);
    expect(commentIsLong(2 * line, line)).toBe(false);
    expect(commentIsLong(3 * line, line)).toBe(false);
  });

  test("rounding slack at the boundary still reads as short", () => {
    expect(commentIsLong(3 * line + 2, line)).toBe(false);
  });

  test("four lines and anything taller is long", () => {
    expect(commentIsLong(3 * line + 3, line)).toBe(true);
    expect(commentIsLong(4 * line, line)).toBe(true);
    expect(commentIsLong(10 * line, line)).toBe(true);
  });

  test("unusable measurements never read as long", () => {
    expect(commentIsLong(0, line)).toBe(false);
    expect(commentIsLong(4 * line, 0)).toBe(false);
    expect(commentIsLong(4 * line, -line)).toBe(false);
    expect(commentIsLong(Number.NaN, line)).toBe(false);
    expect(commentIsLong(4 * line, Number.NaN)).toBe(false);
  });

  test("the toggle reads Show more while clamped and Show less while expanded", () => {
    expect(commentToggleLabel(false)).toBe("Show more");
    expect(commentToggleLabel(true)).toBe("Show less");
  });
});

describe("expanded comment state", () => {
  test("a comment starts clamped", () => {
    expect(isCommentExpanded("itm_state_a", "e1")).toBe(false);
  });

  test("expanded state survives a re-render of the same history", () => {
    setCommentExpanded("itm_state_b", "e1", true);
    // A fresh render of the same item reads the same store, so the comment
    // comes back expanded instead of silently collapsing.
    expect(isCommentExpanded("itm_state_b", "e1")).toBe(true);
    setCommentExpanded("itm_state_b", "e1", true);
    expect(isCommentExpanded("itm_state_b", "e1")).toBe(true);
    setCommentExpanded("itm_state_b", "e1", false);
    expect(isCommentExpanded("itm_state_b", "e1")).toBe(false);
  });

  test("each comment toggles independently", () => {
    setCommentExpanded("itm_state_c", "long", true);
    expect(isCommentExpanded("itm_state_c", "long")).toBe(true);
    expect(isCommentExpanded("itm_state_c", "short")).toBe(false);
    expect(isCommentExpanded("itm_state_c", "other")).toBe(false);
  });

  test("the same event id on another item does not share state", () => {
    setCommentExpanded("itm_state_d", "e1", true);
    expect(isCommentExpanded("itm_state_d", "e1")).toBe(true);
    expect(isCommentExpanded("itm_state_e", "e1")).toBe(false);
  });

  test("item and event ids cannot collide across the boundary", () => {
    expect(commentKey("a-b", "c")).not.toBe(commentKey("a", "b-c"));
    setCommentExpanded("itm-state-f", "e1", true);
    expect(isCommentExpanded("itm", "state-f-e1")).toBe(false);
  });
});
