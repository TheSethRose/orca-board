import { describe, expect, test } from "bun:test";

// Structural assertions for the phone windows layout (item 75, windows slice).
// Bun tests have no layout engine, so these assert the DOM grouping in
// index.html/detail.ts and the rules that give each window its shape at the
// foundation 760px breakpoint; the rendered geometry at 390px, 430px and
// 1280px (full-screen sheet box, sticky close position after scrolling to the
// messages, no sideways overflow, desktop two columns) is covered by fixture
// screenshots taken against a stubbed server on an alternate port.

const html = await Bun.file(new URL("../src/client/index.html", import.meta.url)).text();
const css = await Bun.file(new URL("../src/client/styles.css", import.meta.url)).text();
const detail = await Bun.file(new URL("../src/client/detail.ts", import.meta.url)).text();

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

const sheetStart = phoneCss.indexOf('.detail[data-slot="dialog-content"]:not(.new-card-dialog)');
if (sheetStart === -1) throw new Error("phone detail sheet rule not found");
const sheetBody = phoneCss.slice(sheetStart, phoneCss.indexOf("}", sheetStart));

const detailMarkup = html.slice(
  html.indexOf('<ui-dialog id="detail">'),
  html.indexOf('<ui-dialog id="new-card">'),
);

describe("phone detail sheet at the 760px breakpoint", () => {
  test("the details window fills the viewport with safe-area padding", () => {
    expect(sheetBody).toContain("position: fixed");
    expect(sheetBody).toContain("inset: 0");
    expect(sheetBody).toContain("width: auto");
    expect(sheetBody).toContain("height: auto");
    expect(sheetBody).toContain("max-width: none");
    expect(sheetBody).toContain("max-height: none");
    expect(sheetBody).toContain("margin: 0");
    expect(sheetBody).toContain("overflow: hidden");
    expect(sheetBody).toContain("border-radius: 0");
    expect(sheetBody).toContain("env(safe-area-inset-top");
    expect(sheetBody).toContain("env(safe-area-inset-bottom");
    expect(sheetBody).toContain("env(safe-area-inset-left");
    expect(sheetBody).toContain("env(safe-area-inset-right");
    // Safe-area insets only count with viewport-fit=cover.
    expect(html).toContain("viewport-fit=cover");
  });

  test("the close button never scrolls away: head outside the scrolling body, sticky in the sheet", () => {
    // Markup: the head (title + close) precedes the scrolling body element.
    expect(detailMarkup.indexOf('class="detail-head"')).toBeGreaterThanOrEqual(0);
    expect(detailMarkup.indexOf('class="detail-head"')).toBeLessThan(
      detailMarkup.indexOf('id="detail-body"'),
    );
    expect(detailMarkup).toContain('id="detail-close"');
    // The base grid keeps the head row outside the body scroll area.
    expect(ruleBody(baseCss, '.detail[data-slot="dialog-content"]')).toContain(
      "grid-template-rows: auto minmax(0, 1fr)",
    );
    expect(ruleBody(phoneCss, ".detail-head")).toContain("position: sticky");
    expect(ruleBody(phoneCss, ".detail-head")).toContain("top: 0");
    expect(ruleBody(phoneCss, ".detail-head")).toContain("z-index: 2");
    // The body is the only scroller in the sheet, and only vertically.
    expect(ruleBody(baseCss, ".detail-body")).toContain("overflow-y: auto");
    expect(ruleBody(phoneCss, ".detail-body")).toContain("overflow-x: hidden");
  });

  test("details and history stack above the messages column in one column", () => {
    const layout = ruleBody(phoneCss, ".detail-layout");
    expect(layout).toContain("display: flex");
    expect(layout).toContain("flex-direction: column");
    // DOM order puts the main column (history inside it) before the messages.
    expect(detail).toContain("[main, messagesAside(cardMessages)]");
    expect(detail).toContain("[main, messagesAside(matched)]");
    // The late messages insertion path is unchanged.
    expect(detail).toContain("insertMessagesColumn");
  });

  test("long content cannot widen the sheet", () => {
    expect(phoneCss).toContain("min-width: 0");
    expect(ruleBody(phoneCss, ".detail .markdown pre")).toContain("max-width: 100%");
    expect(ruleBody(phoneCss, ".answer-option")).toContain("max-width: 100%");
    expect(ruleBody(phoneCss, ".answer-option")).toContain("overflow-wrap: anywhere");
  });
});

describe("other phone windows fit the viewport", () => {
  test("new card is bounded with margins and its form scrolls with a sticky head", () => {
    const dialog = ruleBody(phoneCss, '.new-card-dialog[data-slot="dialog-content"]');
    expect(dialog).toContain("width: calc(100vw - 2 * var(--space-4))");
    expect(dialog).toContain("max-width: calc(100vw - 2 * var(--space-4))");
    expect(dialog).toContain("max-height: calc(100dvh - 2 * var(--space-4))");
    expect(dialog).toContain("grid-template-rows: minmax(0, 1fr)");
    expect(ruleBody(phoneCss, ".new-card-form")).toContain("overflow-y: auto");
    expect(ruleBody(phoneCss, ".new-card-form")).toContain("overflow-x: hidden");
    expect(ruleBody(phoneCss, ".new-card-dialog .detail-head")).toContain("padding-block");
  });

  test("messages, search, columns and snoozed panels stay inside the viewport", () => {
    expect(ruleBody(phoneCss, ".messages-panel")).toContain("env(safe-area-inset-top");
    expect(ruleBody(phoneCss, ".messages-panel")).toContain("env(safe-area-inset-bottom");
    expect(ruleBody(phoneCss, ".search-panel")).toContain(
      "width: calc(100vw - 2 * var(--space-4))",
    );
    expect(ruleBody(phoneCss, ".columns-panel")).toContain(
      "max-width: calc(100vw - 2 * var(--space-4))",
    );
    expect(ruleBody(phoneCss, ".snoozed-panel")).toContain(
      "width: min(22rem, calc(100vw - 2 * var(--space-4)))",
    );
  });

  test("decisions, stale and workers views and the image lightbox fit", () => {
    expect(ruleBody(phoneCss, ".decisions-view,\n  .stale-view,\n  .orphans-view")).toContain(
      "padding: var(--space-4)",
    );
    expect(ruleBody(phoneCss, ".image-view-img")).toContain(
      "max-width: calc(100vw - 2 * var(--space-4))",
    );
    expect(ruleBody(phoneCss, ".image-view-close")).toContain("env(safe-area-inset-top");
  });
});

describe("desktop windows are unchanged above the breakpoint", () => {
  test("the base detail and wide widths are untouched", () => {
    expect(ruleBody(baseCss, '.detail[data-slot="dialog-content"]')).toContain(
      "width: min(40rem, calc(100vw - 2 * var(--space-4)))",
    );
    expect(ruleBody(baseCss, '.detail[data-slot="dialog-content"].detail-wide')).toContain(
      "width: min(1100px, calc(100vw - 2 * var(--space-4)))",
    );
    expect(ruleBody(baseCss, '.new-card-dialog[data-slot="dialog-content"]')).toContain(
      "width: min(32rem, calc(100vw - 2 * var(--space-4)))",
    );
  });

  test("the two-column details layout still keys off the 1000px container", () => {
    const containerAt = css.indexOf("@container (min-width: 1000px)");
    expect(containerAt).toBeGreaterThanOrEqual(0);
    const containerBlock = css.slice(
      containerAt,
      css.indexOf("}", css.indexOf("{", containerAt) + 10),
    );
    expect(containerBlock).toContain("grid-template-columns: minmax(0, 3fr) minmax(0, 2fr)");
    // The container rule sits outside (before) the phone windows block.
    expect(containerAt).toBeLessThan(mediaStart);
  });
});
