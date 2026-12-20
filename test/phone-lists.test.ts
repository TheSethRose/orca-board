import { describe, expect, test } from "bun:test";

// Structural assertions for the phone list bounds (item 75, fix round 1).
// Bun tests have no layout engine, so these assert the rules that keep the
// Decisions, Stale and Workers views and the search results inside the phone
// viewport at the shared 760px breakpoint; the rendered geometry (close
// button still on screen after scrolling an eight-row list to its end, page
// not scrolling behind the view, 30 search results ending inside an 844px
// viewport with the input visible, desktop unchanged) is covered by fixture
// screenshots taken against a stubbed server on an alternate port.

const css = await Bun.file(new URL("../src/client/styles.css", import.meta.url)).text();

// The windows phone block is the max-width: 760px block carrying the sheet.
let mediaStart = -1;
let mediaEnd = -1;
for (
  let at = css.indexOf("@media (max-width: 760px)");
  at !== -1;
  at = css.indexOf("@media (max-width: 760px)", at + 1)
) {
  const end = css.indexOf("@media", at + 1);
  const block = css.slice(at, end === -1 ? css.length : end);
  if (block.includes(":not(.new-card-dialog)") && block.includes("safe-area-inset-top")) {
    mediaStart = at;
    mediaEnd = end === -1 ? css.length : end;
    break;
  }
}
if (mediaStart === -1) throw new Error("phone windows media block not found");
const phoneCss = css.slice(mediaStart, mediaEnd);
const baseCss = css.slice(0, mediaStart) + css.slice(mediaEnd);

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(source);
  if (!match) throw new Error(`no CSS rule for ${selector}`);
  return match[1] ?? "";
}

describe("phone list views fill the screen with an internal scroll", () => {
  test("decisions, stale and workers views are fixed to the viewport", () => {
    const body = ruleBody(phoneCss, ".decisions-view,\n  .stale-view,\n  .orphans-view");
    expect(body).toContain("position: fixed");
    expect(body).toContain("inset: 0");
    expect(body).toContain("z-index: 45");
    expect(body).toContain("max-width: none");
    expect(body).toContain("margin: 0");
    expect(body).toContain("overflow: hidden");
    expect(body).toContain("background: var(--bg)");
    expect(body).toContain("padding: var(--space-4)");
    expect(body).toContain("env(safe-area-inset-top");
    expect(body).toContain("env(safe-area-inset-bottom");
  });

  test("view heads stay put while only the lists scroll", () => {
    expect(
      ruleBody(
        phoneCss,
        ".decisions-head,\n  .stale-head,\n  .orphans-head,\n  .stale-days-control",
      ),
    ).toContain("flex: none");
    const lists = ruleBody(phoneCss, ".decisions-list,\n  .stale-list,\n  .orphans-list");
    expect(lists).toContain("flex: 1");
    expect(lists).toContain("min-height: 0");
    expect(lists).toContain("overflow-y: auto");
    expect(lists).toContain("overscroll-behavior: contain");
  });

  test("hidden views still leave the flow on phones and desktop alike", () => {
    expect(ruleBody(baseCss, ".decisions-view[hidden]")).toContain("display: none");
    expect(ruleBody(baseCss, ".stale-view[hidden]")).toContain("display: none");
    expect(ruleBody(baseCss, ".orphans-view[hidden]")).toContain("display: none");
  });
});

describe("phone search results end inside the viewport", () => {
  test("the results panel is capped below the input and scrolls inside", () => {
    const body = ruleBody(phoneCss, ".search-panel");
    // Removing this max-height bound fails this assertion: the panel then
    // runs from below the input to past the bottom of an 844px viewport.
    expect(body).toContain("max-height: calc(100dvh - 9rem - env(safe-area-inset-bottom, 0px))");
    expect(ruleBody(baseCss, ".search-panel")).toContain("overflow-y: auto");
  });
});

describe("phone sheet attachment and answer controls span the full width", () => {
  test("the attachment file row fills the sheet content width", () => {
    const body = ruleBody(phoneCss, ".detail .attachment-file");
    expect(body).toContain("display: flex");
    expect(body).toContain("align-self: stretch");
    expect(ruleBody(phoneCss, ".detail .attachment-file-size")).toContain("flex: none");
    // The name itself truncates with an ellipsis inside the row (base rule),
    // and the desktop chip is still a short pill.
    const name = ruleBody(baseCss, ".attachment-file-name,\n.attachment-image-name");
    expect(name).toContain("min-width: 0");
    expect(name).toContain("text-overflow: ellipsis");
    expect(name).toContain("white-space: nowrap");
    expect(ruleBody(baseCss, ".attachment-file")).toContain("align-self: flex-start");
  });

  test("answer options stack full width in the sheet", () => {
    expect(ruleBody(phoneCss, ".detail .answer-options")).toContain("flex-direction: column");
    expect(ruleBody(phoneCss, ".detail .answer-option")).toContain("width: 100%");
    // Desktop keeps the wrapping inline pills.
    expect(ruleBody(baseCss, ".answer-options")).toContain("flex-wrap: wrap");
  });

  test("the answer input and Submit stack full width in the sheet", () => {
    expect(ruleBody(phoneCss, ".detail .answer-form")).toContain("flex-direction: column");
    const text = ruleBody(phoneCss, ".detail .answer-text");
    expect(text).toContain("flex: none");
    expect(text).toContain("width: 100%");
    expect(ruleBody(phoneCss, ".detail .answer-submit")).toContain("width: 100%");
    // Desktop keeps the inline pair: growing input, packed Submit.
    expect(ruleBody(baseCss, ".answer-text")).toContain("flex: 1");
    expect(ruleBody(baseCss, ".answer-submit")).toContain("flex: none");
  });
});

describe("desktop lists are unchanged above the breakpoint", () => {
  test("views stay in flow with the tall page layout", () => {
    const body = ruleBody(baseCss, ".decisions-view");
    expect(body).not.toContain("position: fixed");
    expect(body).toContain("max-width: 56rem");
    expect(ruleBody(baseCss, ".decisions-list")).not.toContain("overflow-y: auto");
    expect(ruleBody(baseCss, ".stale-list")).not.toContain("overflow-y: auto");
    expect(ruleBody(baseCss, ".orphans-list")).not.toContain("overflow-y: auto");
  });

  test("the desktop search cap is untouched", () => {
    expect(ruleBody(baseCss, ".search-panel")).toContain(
      "max-height: calc(100dvh - var(--space-4))",
    );
  });
});
