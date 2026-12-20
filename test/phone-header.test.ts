import { describe, expect, test } from "bun:test";

// Structural assertions for the phone header layout (item 75 foundation slice).
// Bun tests have no layout engine, so these assert the DOM grouping in
// index.html and the rules that give each row its shape; the rendered
// geometry at 390px, 430px and 1280px is covered by fixture screenshots.

const html = await Bun.file(new URL("../src/client/index.html", import.meta.url)).text();
const css = await Bun.file(new URL("../src/client/styles.css", import.meta.url)).text();
const main = await Bun.file(new URL("../src/client/main.ts", import.meta.url)).text();

const header = html.slice(html.indexOf('<header class="bar">'), html.indexOf("</header>"));
const barTop = header.slice(
  header.indexOf('<div class="bar-top">'),
  header.indexOf('<span class="bar-row-break"'),
);
const controls = header.slice(header.indexOf('<div class="bar-controls">'));

// The phone block is the max-width: 760px block that carries the header rows.
let mediaStart = -1;
let mediaEnd = -1;
for (
  let at = css.indexOf("@media (max-width: 760px)");
  at !== -1;
  at = css.indexOf("@media (max-width: 760px)", at + 1)
) {
  const end = css.indexOf("@media", at + 1);
  if (css.slice(at, end).includes(".bar-controls")) {
    mediaStart = at;
    mediaEnd = end;
    break;
  }
}
if (mediaStart === -1) throw new Error("phone header media block not found");
const phoneCss = css.slice(mediaStart, mediaEnd);
const baseCss = css.slice(0, mediaStart) + css.slice(mediaEnd);

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(source);
  if (!match) throw new Error(`no CSS rule for ${selector}`);
  return match[1] ?? "";
}

const CONTROL_IDS = [
  "messages-open",
  "new-card-open",
  "decisions-open",
  "stale-open",
  "orphans-open",
  "columns-open",
  "hide-bots-open",
  "snoozed-open",
] as const;

describe("phone header markup", () => {
  test("title, search and the updated line sit in the first header row", () => {
    expect(barTop).toContain("<h1>Orca board</h1>");
    expect(barTop).toContain('id="board-search"');
    expect(barTop).toContain('class="updated-group"');
    expect(barTop.indexOf("<h1>")).toBeLessThan(barTop.indexOf('id="board-search"'));
    expect(barTop.indexOf('id="board-search"')).toBeLessThan(
      barTop.indexOf('class="updated-group"'),
    );
  });

  test("all controls sit in the controls group, in order", () => {
    const positions = CONTROL_IDS.map((id) => controls.indexOf(`id="${id}"`));
    for (const [index, position] of positions.entries()) {
      expect(position, CONTROL_IDS[index]).toBeGreaterThanOrEqual(0);
    }
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  test("bot chips sit between the top group and the controls group in the header", () => {
    const filterAt = header.indexOf('<ui-toggle-group id="bot-filter"');
    expect(filterAt).toBeGreaterThan(header.indexOf('<span class="bar-row-break"'));
    expect(filterAt).toBeLessThan(header.indexOf('<div class="bar-controls">'));
    expect(header.slice(filterAt)).toContain('value="*"');
    expect(header.slice(filterAt)).toContain(">All</button>");
  });
});

describe("phone header rows at the 760px breakpoint", () => {
  test("search is usable full width on the first screen, with no desktop width cap", () => {
    expect(ruleBody(phoneCss, ".bar-top .search")).toContain("flex: 1 1 100%");
    expect(ruleBody(phoneCss, ".bar-top .search")).toContain("min-width: 0");
    expect(ruleBody(phoneCss, ".bar-top .search")).toContain("max-width: none");
  });

  test("the View menu items render inline in the phone controls row", () => {
    // The hidden attribute must not win over the phone layout, or Columns,
    // Hide bots and Snoozed would have no rendered box on phones.
    expect(ruleBody(phoneCss, ".view-menu[hidden]")).toContain("display: contents");
    expect(ruleBody(phoneCss, ".bar-controls .view-menu-item")).toContain("flex: none");
    // The Messages count badge stays off phones so the button keeps its width.
    expect(ruleBody(phoneCss, ".messages-count")).toContain("display: none");
  });

  test("controls form one sideways-scrolling row with no wrapping", () => {
    const body = ruleBody(phoneCss, ".bar-controls");
    expect(body).toContain("flex-wrap: nowrap");
    expect(body).toContain("overflow-x: auto");
    expect(ruleBody(phoneCss, ".bar-controls > *")).toContain("flex: none");
  });

  test("New card leads the controls row so it needs no row scrolling", () => {
    expect(ruleBody(phoneCss, "#new-card-open")).toContain("order: -1");
  });

  test("bot chips form one sideways-scrolling row with no wrapping", () => {
    const body = ruleBody(phoneCss, "#bot-filter");
    expect(body).toContain("flex-wrap: nowrap");
    expect(body).toContain("overflow-x: auto");
    expect(ruleBody(phoneCss, "#bot-filter > *")).toContain("flex: none");
    // On desktop the chips also stay on one row and scroll inside the group.
    expect(ruleBody(baseCss, '.filter[data-slot="toggle-group"]')).toContain("flex-wrap: nowrap");
  });

  test("empty columns take one compact line at phone width", () => {
    const body = ruleBody(phoneCss, ".empty");
    expect(body).toContain("flex-direction: row");
    expect(body).toContain("padding: var(--space-2) var(--space-3)");
    // Desktop keeps the tall dashed box: the base rule is untouched.
    expect(ruleBody(baseCss, ".empty")).toContain("padding: var(--space-5) var(--space-3)");
    expect(ruleBody(baseCss, ".empty")).toContain("flex-direction: column");
    // The rendered note keeps today's text and class.
    expect(main).toContain('className: "empty"');
    expect(main).toContain('"All clear"');
  });
});

describe("desktop header is two rows above the breakpoint", () => {
  test("the phone wrappers have no box of their own on desktop", () => {
    expect(ruleBody(baseCss, ".bar-top,\n.bar-controls")).toContain("display: contents");
  });

  test("desktop order puts title, updated line, search, Messages and New card on row one", () => {
    expect(ruleBody(baseCss, ".bar h1")).toContain("order: 1");
    expect(ruleBody(baseCss, ".updated-group")).toContain("order: 2");
    expect(ruleBody(baseCss, ".search")).toContain("order: 3");
    expect(ruleBody(baseCss, ".search")).toContain("max-width: 360px");
    expect(ruleBody(baseCss, ".search")).toContain("min-width: 12rem");
    expect(ruleBody(baseCss, "#messages-open")).toContain("order: 4");
    expect(ruleBody(baseCss, "#new-card-open")).toContain("order: 5");
    expect(ruleBody(baseCss, ".bar-row-break")).toContain("flex: 0 0 100%");
  });

  test("desktop order puts chips, divider, attention chips and View on row two", () => {
    expect(ruleBody(baseCss, "#bot-filter")).toContain("order: 7");
    expect(ruleBody(baseCss, ".bar-divider")).toContain("order: 8");
    expect(ruleBody(baseCss, "#decisions-open")).toContain("order: 9");
    expect(ruleBody(baseCss, "#stale-open")).toContain("order: 10");
    expect(ruleBody(baseCss, "#orphans-open")).toContain("order: 11");
    expect(ruleBody(baseCss, ".view-group")).toContain("order: 12");
  });
});
