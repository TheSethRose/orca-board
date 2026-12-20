import { afterEach, describe, expect, test } from "bun:test";
import type { Item } from "../src/board";
import { initDecisions } from "../src/client/decisions";
import { type BoardViewSnapshot, restoreBoardPosition } from "../src/decisions";

// A tiny fake DOM, just enough for the real decisions view module to run:
// elements by id, class/dataset matching, closest/querySelector for the
// selectors the view uses, focus tracking, and a body fallback when a
// focused node is replaced out of the tree (what a browser does).
class FakeElement {
  tagName: string;
  parent: FakeElement | null = null;
  children: (FakeElement | string)[] = [];
  dataset: Record<string, string> = {};
  style = { setProperty: () => {} };
  disabled = false;
  hidden = false;
  _id = "";
  scrollLeft = 0;
  scrollTop = 0;
  private attrs = new Map<string, string>();
  private ownText = "";
  classes = new Set<string>();
  private listeners = new Map<string, ((event: never) => void)[]>();
  _html = "";

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get className() {
    return [...this.classes].join(" ");
  }
  set className(value: string) {
    this.classes = new Set(value.split(/\s+/).filter(Boolean));
  }
  get classList() {
    const classes = this.classes;
    return {
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
      contains: (name: string) => classes.has(name),
      toggle: (name: string, force?: boolean) => {
        if (force === true) classes.add(name);
        else if (force === false) classes.delete(name);
        else if (classes.has(name)) classes.delete(name);
        else classes.add(name);
      },
    };
  }
  get textContent() {
    return (
      this.ownText + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
    );
  }
  set textContent(value: string) {
    this.ownText = value;
    this.children = [];
  }
  set innerHTML(value: string) {
    this._html = value;
  }
  get innerHTML() {
    return this._html;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  toggleAttribute(name: string, force?: boolean) {
    const on = force ?? !this.attrs.has(name);
    if (on) this.attrs.set(name, "");
    else this.attrs.delete(name);
  }
  append(...kids: (FakeElement | string)[]) {
    for (const kid of kids) {
      if (typeof kid !== "string") kid.parent = this;
      this.children.push(kid);
    }
  }
  replaceChildren(...kids: (FakeElement | string)[]) {
    for (const kid of this.children) {
      if (typeof kid !== "string") kid.parent = null;
    }
    this.children = [];
    this.append(...kids);
    activeDoc?.settleFocus();
  }
  addEventListener(type: string, fn: (event: never) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  click() {
    for (const fn of this.listeners.get("click") ?? []) fn({ target: this } as never);
  }
  focus() {
    if (activeDoc) {
      activeDoc.activeElement = this;
      activeDoc.events.push(`focus:${this._id || this.className}`);
    }
  }
  contains(node: FakeElement | null): boolean {
    for (let cur: FakeElement | null = node; cur; cur = cur.parent) {
      if (cur === this) return true;
    }
    return false;
  }
  closest(selector: string): FakeElement | null {
    for (let cur: FakeElement | null = this; cur; cur = cur.parent) {
      if (selector.split(",").some((part) => matches(cur, part.trim()))) return cur;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const kid of el.children) {
        if (typeof kid === "string") continue;
        if (matches(kid, selector)) out.push(kid);
        walk(kid);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  getBoundingClientRect() {
    const sibs = this.parent
      ? this.parent.children.filter((c): c is FakeElement => typeof c !== "string")
      : [];
    return { top: Math.max(0, sibs.indexOf(this)) * 100 };
  }
}

function matches(el: FakeElement, part: string): boolean {
  let rest = part;
  const not = /:not\((\.[\w-]+)\)$/.exec(rest);
  if (not) {
    rest = rest.slice(0, not.index);
    if (el.classes.has((not[1] as string).slice(1))) return false;
  }
  const attr = /\[([\w-]+)="([^"]*)"\]/.exec(rest);
  if (attr) {
    rest = rest.replace(attr[0], "");
    const key = (attr[1] as string).startsWith("data-")
      ? (attr[1] as string).slice(5)
      : (attr[1] as string);
    if (el.dataset[key] !== attr[2]) return false;
  }
  const classes = [...rest.matchAll(/\.([\w-]+)/g)].map((m) => m[1] as string);
  const tag = rest.replace(/\.[\w-]+/g, "").trim();
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  return classes.every((c) => el.classes.has(c));
}

class FakeDocument {
  body = new FakeElement("body");
  activeElement: FakeElement | null = null;
  byId = new Map<string, FakeElement>();
  events: string[] = [];
  constructor() {
    this.activeElement = this.body;
  }
  createElement(tag: string) {
    return new FakeElement(tag);
  }
  getElementById(id: string) {
    return this.byId.get(id) ?? null;
  }
  addEventListener() {}
  settleFocus() {
    if (
      this.activeElement &&
      this.activeElement !== this.body &&
      !this.body.contains(this.activeElement)
    ) {
      this.activeElement = this.body;
    }
  }
}

let activeDoc: FakeDocument | null = null;
const globals = globalThis as Record<string, unknown>;
const saved = { document: globals.document, window: globals.window, CSS: globals.CSS };

afterEach(() => {
  globals.document = saved.document;
  globals.window = saved.window;
  globals.CSS = saved.CSS;
  activeDoc = null;
});

interface World {
  doc: FakeDocument;
  openButton: FakeElement;
  count: FakeElement;
  view: FakeElement;
  list: FakeElement;
  close: FakeElement;
  board: FakeElement;
  scrollBy: [number, number][];
  scrollTo: [number, number][];
}

function makeWorld(missing = false): World {
  const doc = new FakeDocument();
  activeDoc = doc;
  const mk = (id: string, tag = "div") => {
    const el = new FakeElement(tag);
    el._id = id;
    doc.byId.set(id, el);
    doc.body.append(el);
    return el;
  };
  const openButton = mk("decisions-open", "button") as FakeElement;
  const count = mk("decisions-count");
  const view = mk("decisions-view");
  view.hidden = true;
  const list = mk("decisions-list");
  view.append(list);
  const close = mk("decisions-close", "button");
  mk("detail");
  if (missing) {
    doc.byId.delete("decisions-open");
    doc.byId.delete("decisions-count");
    doc.byId.delete("decisions-view");
    doc.byId.delete("decisions-list");
    doc.byId.delete("decisions-close");
  }
  const board = new FakeElement("main");
  doc.body.append(board);
  const scrollBy: [number, number][] = [];
  const scrollTo: [number, number][] = [];
  globals.document = doc;
  globals.window = {
    scrollY: 0,
    scrollTo: (x: number, y: number) => {
      scrollTo.push([x, y]);
      doc.events.push(`scroll:${y}`);
    },
    scrollBy: (x: number, y: number) => scrollBy.push([x, y]),
    getSelection: () => ({ toString: () => "" }),
  };
  globals.CSS = { escape: (s: string) => s };
  return { doc, openButton, count, view, list, close, board, scrollBy, scrollTo };
}

const rawItem = (overrides: Partial<Item>): Item => ({
  id: "itm_1",
  number: 1,
  title: "A decision",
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

const rowIds = (world: World) =>
  world.list.children
    .filter((c): c is FakeElement => typeof c !== "string")
    .map((c) => c.dataset.id);

describe("decisions view through the clicked count", () => {
  test("filter on and deciding column hidden: count and list include the filtered-out bot, oldest created first, each once", () => {
    const world = makeWorld();
    // Nova's item is oldest created but has the freshest activity; atlas's is younger.
    const novaItem = rawItem({
      id: "itm_nova",
      owner: "nova",
      title: "Choose a host",
      status: "needs_you",
      createdAt: 100,
      changedAt: 9_000,
    });
    const atlasItem = rawItem({
      id: "itm_atlas",
      owner: "atlas",
      title: "Yours to plan",
      status: "planned",
      assignee: "You",
      assigneeKind: "owner",
      createdAt: 200,
      changedAt: 1_000,
    });
    const quietWork = rawItem({
      id: "itm_work",
      owner: "atlas",
      status: "in_progress",
      createdAt: 50,
      changedAt: 500,
    });
    // The raw loaded list, exactly what the board wiring hands the view: both
    // deciding items present even though the filter hides nova and the board
    // settings hide both deciding columns. A repeated row still shows once.
    const loaded = [atlasItem, quietWork, novaItem, novaItem];
    const disabledCalls: boolean[] = [];
    const applied: BoardViewSnapshot[] = [];
    const opened: Item[] = [];
    const view = initDecisions({
      getItems: () => loaded,
      boardEl: world.board as unknown as HTMLElement,
      openItem: (item) => opened.push(item),
      captureState: () => ({
        bots: ["atlas"],
        columnSettings: { order: [], hidden: ["needs_you", "planned"], hiddenBots: [] },
        boardScrollLeft: 0,
        boardScrollTop: 0,
        windowScrollY: 0,
        focusedCardId: null,
      }),
      applyState: (state) => applied.push(state),
      setControlsDisabled: (disabled) => disabledCalls.push(disabled),
    });
    view.update();
    expect(world.count.textContent).toBe("2");

    world.openButton.click();
    expect(world.view.hidden).toBe(false);
    expect(world.board.hidden).toBe(true);
    expect(disabledCalls).toEqual([true]);
    expect(rowIds(world)).toEqual(["itm_nova", "itm_atlas"]);
    const titles = world.list.children
      .filter((c): c is FakeElement => typeof c !== "string")
      .map((c) => c.textContent);
    expect(titles[0]).toContain("Choose a host");
    expect(titles[0]).toContain("nova");
    expect(titles[1]).toContain("Yours to plan");

    // A row click opens that item (the read-only wiring is main's job).
    const atlasButton = world.list.querySelector('button.decision-open[data-id="itm_atlas"]');
    atlasButton?.click();
    expect(opened.map((i) => i.id)).toEqual(["itm_atlas"]);

    world.close.click();
    expect(world.view.hidden).toBe(true);
    expect(world.board.hidden).toBe(false);
    expect(disabledCalls).toEqual([true, false]);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.bots).toEqual(["atlas"]);
    expect(applied[0]?.columnSettings.hidden).toEqual(["needs_you", "planned"]);
  });

  test("closing lands back at the board scroll position, restored after focus settles", () => {
    const world = makeWorld();
    const loaded = [rawItem({ id: "itm_a", title: "First", createdAt: 100 })];
    initDecisions({
      getItems: () => loaded,
      boardEl: world.board as unknown as HTMLElement,
      openItem: () => {},
      captureState: () => ({
        bots: [],
        columnSettings: { order: [], hidden: [], hiddenBots: [] },
        boardScrollLeft: 120,
        boardScrollTop: 0,
        windowScrollY: 480,
        focusedCardId: null,
      }),
      // Mirrors the board wiring: the restore ends on the window scroll.
      applyState: (state) => {
        world.doc.events.push("apply");
        (globals.window as { scrollTo: (x: number, y: number) => void }).scrollTo(
          0,
          state.windowScrollY,
        );
      },
      setControlsDisabled: () => {},
    });
    world.openButton.click();
    world.close.click();
    const events = world.doc.events;
    const focusAt = events.lastIndexOf("focus:decisions-open");
    const scrollAt = events.lastIndexOf("scroll:480");
    expect(focusAt).toBeGreaterThanOrEqual(0);
    expect(scrollAt).toBeGreaterThan(focusAt);
    expect(world.scrollTo).toContainEqual([0, 480]);
  });

  test("closing with a saved focused card restores both board scroll axes after focus", () => {
    const world = makeWorld();
    const loaded = [rawItem({ id: "itm_a", title: "First", createdAt: 100 })];
    const board = world.board;
    initDecisions({
      getItems: () => loaded,
      boardEl: board as unknown as HTMLElement,
      openItem: () => {},
      captureState: () => ({
        bots: [],
        columnSettings: { order: [], hidden: [], hiddenBots: [] },
        boardScrollLeft: 352,
        boardScrollTop: 64,
        windowScrollY: 480,
        focusedCardId: "itm_saved_card",
      }),
      // The board wiring's restore (restoreBoardPosition), with a focus
      // that moves the board scroll the way a browser does when it brings
      // the saved card into view.
      applyState: (state) => {
        restoreBoardPosition(state, {
          focusCard: () => {
            board.scrollLeft = 24;
            board.scrollTop = 10;
            world.doc.events.push("focus-card");
          },
          scrollBoard: (left, top) => {
            board.scrollLeft = left;
            board.scrollTop = top;
          },
          scrollWindow: (y) => {
            (globals.window as { scrollTo: (x: number, y: number) => void }).scrollTo(0, y);
          },
        });
      },
      setControlsDisabled: () => {},
    });
    world.openButton.click();
    // While the view is open the board sits hidden; its scroll moves on.
    board.scrollLeft = 24;
    board.scrollTop = 10;
    world.close.click();
    expect(board.scrollLeft).toBe(352);
    expect(board.scrollTop).toBe(64);
    expect(world.scrollTo).toContainEqual([0, 480]);
    expect(world.doc.events.lastIndexOf("scroll:480")).toBeGreaterThan(
      world.doc.events.indexOf("focus-card"),
    );
  });

  test("a refresh removing the focused row moves focus to the next survivor, then the close button", () => {
    const world = makeWorld();
    let loaded = [
      rawItem({ id: "itm_a", title: "First", createdAt: 100 }),
      rawItem({ id: "itm_b", title: "Second", createdAt: 200 }),
      rawItem({ id: "itm_c", title: "Third", createdAt: 300 }),
    ];
    const view = initDecisions({
      getItems: () => loaded,
      boardEl: world.board as unknown as HTMLElement,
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
    world.openButton.click();
    const secondButton = world.list.querySelector('button.decision-open[data-id="itm_b"]');
    secondButton?.focus();
    expect((world.doc.activeElement as FakeElement).dataset.id).toBe("itm_b");

    loaded = loaded.filter((i) => i.id !== "itm_b");
    view.update();
    expect(rowIds(world)).toEqual(["itm_a", "itm_c"]);
    // Focus lands on the next surviving row, never the bare page.
    expect(world.doc.activeElement).not.toBe(world.doc.body);
    expect((world.doc.activeElement as FakeElement).dataset.id).toBe("itm_c");

    loaded = [];
    view.update();
    expect(world.doc.activeElement).toBe(world.close);
    expect(world.list.textContent).toContain("Nothing needs you");
  });

  test("a refresh keeps the focused row in place on screen", () => {
    const world = makeWorld();
    let loaded = [
      rawItem({ id: "itm_a", title: "First", createdAt: 100 }),
      rawItem({ id: "itm_b", title: "Second", createdAt: 200 }),
      rawItem({ id: "itm_c", title: "Third", createdAt: 300 }),
    ];
    const view = initDecisions({
      getItems: () => loaded,
      boardEl: world.board as unknown as HTMLElement,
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
    world.openButton.click();
    world.list.querySelector('button.decision-open[data-id="itm_b"]')?.focus();
    // Row above the focused one leaves: the focused row moves up one row
    // (100px in this fake layout) and the view scrolls back by the same.
    loaded = loaded.filter((i) => i.id !== "itm_a");
    view.update();
    expect(world.scrollBy).toContainEqual([0, -100]);
    expect((world.doc.activeElement as FakeElement).dataset.id).toBe("itm_b");
  });
});

describe("decisions view never breaks the board", () => {
  test("missing view elements give a no-op handle instead of throwing", () => {
    makeWorld(true);
    const config = {
      getItems: () => [],
      boardEl: new FakeElement("main") as unknown as HTMLElement,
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
    };
    let view: ReturnType<typeof initDecisions> | undefined;
    expect(() => {
      view = initDecisions(config);
    }).not.toThrow();
    expect(() => view?.update()).not.toThrow();
  });

  test("a throwing item read is caught inside update", () => {
    const world = makeWorld();
    const view = initDecisions({
      getItems: () => {
        throw new Error("list read failed");
      },
      boardEl: world.board as unknown as HTMLElement,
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
    expect(() => view.update()).not.toThrow();
  });
});
