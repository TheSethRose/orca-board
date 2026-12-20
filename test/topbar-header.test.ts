import { afterAll, describe, expect, test } from "bun:test";
import type { Item, OrphanReport } from "../src/board";
import { initDecisions } from "../src/client/decisions";
import { initOrphans } from "../src/client/orphans";
import { initStale } from "../src/client/stale";
import { createViewMenu } from "../src/client/view-menu";
import { clickEvent, FakeDocument, type FakeElement } from "./fake-dom";

// Two-row desktop header (item 76 foundation): markup grouping in the shipped
// page, zero-badge hiding in the header modules, and the View menu's open,
// close and focus behavior driven through its real handlers. Rendered heights
// at 1920/1280 and the phone comparison are covered by fixture screenshots.

const html = await Bun.file(new URL("../src/client/index.html", import.meta.url)).text();
const css = await Bun.file(new URL("../src/client/styles.css", import.meta.url)).text();

const globals = globalThis as { document?: unknown };
const previousDocument = globals.document;
const doc = new FakeDocument();
globals.document = doc;
const { createMessagesPanel } = await import("../src/client/messages-panel");
type MessagesPanelDeps = Parameters<typeof createMessagesPanel>[0];

afterAll(() => {
  globals.document = previousDocument;
});

function mk(tag = "div"): FakeElement {
  const node = doc.createElement(tag);
  doc.body.append(node);
  return node;
}

const rawItem = (overrides: Partial<Item>): Item => ({
  id: "itm_1",
  number: 1,
  title: "A card",
  status: "needs_you",
  owner: "atlas",
  assignee: null,
  assigneeKind: null,
  doneMeans: null,
  description: null,
  snoozedUntil: null,
  changedAt: 1_000,
  createdAt: 0,
  closedAt: null,
  pr: null,
  questions: [],
  wait: null,
  workers: null,
  ...overrides,
});

describe("top-bar markup", () => {
  const header = html.slice(html.indexOf('<header class="bar">'), html.indexOf("</header>"));

  test("the View menu holds Columns, Hide bots and Snoozed in order", () => {
    const menu = header.slice(header.indexOf('id="view-menu"'), header.indexOf("</header>"));
    const columns = menu.indexOf('id="columns-open"');
    const hideBots = menu.indexOf('id="hide-bots-open"');
    const snoozed = menu.indexOf('id="snoozed-open"');
    expect(columns).toBeGreaterThanOrEqual(0);
    expect([columns, hideBots, snoozed]).toEqual(
      [columns, hideBots, snoozed].sort((a, b) => a - b),
    );
    expect(header).toContain('id="view-open"');
    expect(header).toContain('aria-controls="view-menu"');
    expect(css).toContain(".view-menu[hidden]");
  });

  test("the search input keeps its one identity and label, with no results panel", () => {
    expect(header.split('id="board-search"')).toHaveLength(2);
    expect(header).toContain('for="board-search"');
    expect(header).not.toContain('id="search-panel"');
  });

  test("header padding and border keep the 16px by 24px box", () => {
    const barRule = /\.bar\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(barRule).toContain("padding: var(--space-4) var(--space-5)");
    expect(barRule).toContain("border-bottom: 1px solid var(--line)");
  });
});

describe("zero badges hide and return above zero", () => {
  test("decisions badge hides at zero and shows red-ready above zero", () => {
    const openButton = mk("button");
    const count = mk("span");
    const view = mk("div");
    view.hidden = true;
    const list = mk("div");
    view.append(list);
    const close = mk("button");
    mk("div");
    let items: Item[] = [];
    // initDecisions looks elements up by id; register this world's by hand.
    doc.register("decisions-open", openButton);
    doc.register("decisions-count", count);
    doc.register("decisions-view", view);
    doc.register("decisions-list", list);
    doc.register("decisions-close", close);
    doc.register("detail", mk("div"));
    const decisions = initDecisions({
      getItems: () => items,
      boardEl: mk("main") as unknown as HTMLElement,
      openItem: () => {},
      captureState: () => ({
        bots: [],
        columnSettings: { order: [], hidden: [], hiddenBots: [] },
        boardScrollLeft: 0,
        boardScrollTop: 0,
        windowScrollY: 0,
        focusedCardId: null,
      }),
      applyState: () => {},
      setControlsDisabled: () => {},
    });
    decisions.update();
    expect(count.textContent).toBe("0");
    expect(count.hidden).toBe(true);
    items = [rawItem({})];
    decisions.update();
    expect(count.textContent).toBe("1");
    expect(count.hidden).toBe(false);
    expect(openButton.classList.contains("has-decisions")).toBe(true);
    items = [];
    decisions.update();
    expect(count.hidden).toBe(true);
    expect(openButton.classList.contains("has-decisions")).toBe(false);
  });

  test("stale badge hides at zero and shows above zero", () => {
    const openButton = mk("button");
    const count = mk("span");
    const view = mk("div");
    view.hidden = true;
    const list = mk("div");
    view.append(list);
    const close = mk("button");
    const days = mk("input");
    doc.register("stale-open", openButton);
    doc.register("stale-count", count);
    doc.register("stale-view", view);
    doc.register("stale-list", list);
    doc.register("stale-close", close);
    doc.register("stale-days", days);
    doc.register("detail", mk("div"));
    const now = Date.now();
    let items: Item[] = [
      rawItem({
        id: "fresh",
        status: "in_progress",
        changedAt: now - 3_600_000,
        createdAt: now - 3_600_000,
      }),
    ];
    const stale = initStale({
      getItems: () => items,
      boardEl: mk("main") as unknown as HTMLElement,
      openItem: () => {},
      captureState: () => ({
        bots: [],
        columnSettings: { order: [], hidden: [], hiddenBots: [] },
        boardScrollLeft: 0,
        boardScrollTop: 0,
        windowScrollY: 0,
        focusedCardId: null,
      }),
      applyState: () => {},
      setControlsDisabled: () => {},
      getDays: () => 7,
      setDays: () => {},
    });
    stale.update();
    expect(count.textContent).toBe("0");
    expect(count.hidden).toBe(true);
    items = [
      rawItem({
        id: "old",
        status: "in_progress",
        changedAt: now - 12 * 86_400_000,
        lastActivityAt: now - 12 * 86_400_000,
        createdAt: now - 20 * 86_400_000,
      }),
    ];
    stale.update();
    expect(count.textContent).toBe("1");
    expect(count.hidden).toBe(false);
  });

  test("workers badge hides only at a known zero, checking stays visible", () => {
    const openButton = mk("button");
    const count = mk("span");
    const view = mk("div");
    view.hidden = true;
    const list = mk("div");
    view.append(list);
    const close = mk("button");
    doc.register("orphans-open", openButton);
    doc.register("orphans-count", count);
    doc.register("orphans-view", view);
    doc.register("orphans-list", list);
    doc.register("orphans-close", close);
    doc.register("detail", mk("div"));
    let report: OrphanReport | undefined;
    const orphans = initOrphans({
      getReport: () => report,
      boardEl: mk("main") as unknown as HTMLElement,
      captureState: () => ({
        bots: [],
        columnSettings: { order: [], hidden: [], hiddenBots: [] },
        boardScrollLeft: 0,
        boardScrollTop: 0,
        windowScrollY: 0,
        focusedCardId: null,
      }),
      applyState: () => {},
      setControlsDisabled: () => {},
      closeOtherViews: () => {},
    });
    orphans.update();
    expect(count.textContent).toBe("…");
    expect(count.hidden).toBe(false);
    report = {
      complete: true,
      orphans: [],
      total: 0,
      incompleteBots: [],
      comparedAt: 1_000,
    };
    orphans.update();
    expect(count.textContent).toBe("0");
    expect(count.hidden).toBe(true);
    report = {
      complete: true,
      orphans: [
        {
          dispatchId: "ctx_1",
          bot: "atlas",
          agent: null,
          title: null,
          state: null,
          pr: null,
          startedAt: 1_000,
          source: null,
          workspace: null,
          server: null,
        },
      ],
      total: 1,
      incompleteBots: [],
      comparedAt: 1_000,
    };
    orphans.update();
    expect(count.textContent).toBe("1");
    expect(count.hidden).toBe(false);
  });

  test("messages badge hides at zero and names the count above zero", () => {
    const button = mk("button");
    const badge = mk("span");
    badge.className = "messages-count";
    badge.hidden = true;
    button.append(mk("span"), badge);
    const panel = createMessagesPanel({
      button,
      panel: mk("aside"),
      backdrop: mk("div"),
      close: mk("button"),
      filterBar: mk("div"),
      filterLabel: mk("span"),
      clear: mk("button"),
      state: mk("p"),
      list: mk("div"),
      getMessages: () => [],
      getItems: () => [],
      isFailed: () => false,
      loadMessages: () => {},
    } as unknown as MessagesPanelDeps);
    panel.setUnreadBadge(0);
    expect(badge.textContent).toBe("0");
    expect(badge.hidden).toBe(true);
    expect(button.getAttribute("aria-label")).toBe("Messages");
    panel.setUnreadBadge(3);
    expect(badge.textContent).toBe("3");
    expect(badge.hidden).toBe(false);
    expect(button.getAttribute("aria-label")).toBe("Messages, 3 recent");
  });
});

describe("view menu behavior", () => {
  function setup(onOpen: () => void = () => {}) {
    const button = mk("button");
    const menu = mk("div");
    menu.hidden = true;
    const items = [mk("button"), mk("button"), mk("button")];
    for (const item of items) menu.append(item);
    const viewMenu = createViewMenu({
      button: button as unknown as HTMLButtonElement,
      menu: menu as unknown as HTMLElement,
      onOpen,
    });
    return { button, menu, items, viewMenu };
  }

  test("click opens toward peers first, focuses the first item, and toggles shut", () => {
    let opens = 0;
    const { button, menu, items, viewMenu } = setup(() => {
      opens += 1;
    });
    button.dispatchEvent(clickEvent());
    expect(opens).toBe(1);
    expect(menu.hidden).toBe(false);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(doc.activeElement).toBe(items[0] as FakeElement);
    expect(viewMenu.isOpen()).toBe(true);
    button.dispatchEvent(clickEvent());
    expect(menu.hidden).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  test("Escape closes and returns focus to the View button", () => {
    const { button, menu } = setup();
    button.dispatchEvent(clickEvent());
    expect(menu.hidden).toBe(false);
    doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
    expect(menu.hidden).toBe(true);
    expect(doc.activeElement).toBe(button);
  });

  test("a press on blank space closes and returns focus to the View button", () => {
    const { button, menu, items } = setup();
    button.dispatchEvent(clickEvent());
    (items[1] as FakeElement).focus();
    const outside = mk("div");
    doc.dispatchEvent({ type: "pointerdown", target: outside });
    expect(menu.hidden).toBe(true);
    // The browser drops focus to the body on the press itself; the menu puts
    // it back on the View button when the press completes.
    doc.dispatchEvent({ type: "pointerup", target: outside });
    expect(doc.activeElement).toBe(button);
  });

  test("a press on another control closes without stealing its focus", () => {
    const { button, menu } = setup();
    const other = mk("button");
    button.dispatchEvent(clickEvent());
    other.focus();
    // Native presses focus the landed control themselves; the menu close
    // must leave that focus where the press put it, press-up included.
    doc.dispatchEvent({ type: "pointerdown", target: other });
    doc.dispatchEvent({ type: "pointerup", target: other });
    expect(menu.hidden).toBe(true);
    expect(doc.activeElement).toBe(other);
    expect(doc.activeElement).not.toBe(button);
  });

  test("picking an item closes the menu and leaves focus in the picker", () => {
    const { button, menu, items } = setup();
    const first = items[0] as FakeElement;
    const third = items[2] as FakeElement;
    button.dispatchEvent(clickEvent());
    third.dispatchEvent(clickEvent());
    expect(menu.hidden).toBe(true);
    // The picker's own handler would have moved focus by now; the menu close
    // must not pull it back to the View button.
    expect(doc.activeElement).toBe(first);
  });

  test("the shared close used by peer views hides an open menu", () => {
    const { button, menu, viewMenu } = setup();
    button.dispatchEvent(clickEvent());
    viewMenu.close(false);
    expect(menu.hidden).toBe(true);
    viewMenu.close(false);
    expect(menu.hidden).toBe(true);
  });
});
