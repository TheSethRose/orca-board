import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * End-to-end UI proof for the header search box and the workers view, through
 * the real client entry. Like the snooze UI test, the driver runs in a child
 * Bun process: the board entry and the detail module read their DOM elements
 * at import time, and bun test shares one module registry across test files,
 * so booting the real entry here would bind those modules to this harness for
 * every later file. In the child, the driver gives the real entry a small
 * fake DOM, stubbed reads routed by URL, and a fixed clock, then drives the
 * real handlers: the bot filter, the Done Clear button, typing in the search
 * box (which filters the visible cards in place, with no pop-up), opening a
 * card from the filtered board, and Escape in the box. It asserts the reads
 * the lifecycle actually requested and that Clear state, the 24-hour Done
 * window contents, the bot filter, the hidden column, and scroll position
 * survive. Removing the header wiring or the in-place filter from the client
 * entry fails this test.
 */
const driverSource = `
import { mock } from "bun:test";

type Listener = (event: never) => void;

class FakeElement {
  tagName: string;
  parentNode: FakeElement | null = null;
  children: FakeElement[] = [];
  dataset: Record<string, string> = {};
  style: Record<string, string> & { setProperty: (name: string, value: string) => void } =
    Object.assign({ setProperty: (_name: string, _value: string) => {} }, {} as Record<
      string,
      string
    >);
  hidden = false;
  open = false;
  disabled = false;
  value: unknown = "";
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  title = "";
  innerHTML = "";
  scrollLeft = 0;
  scrollTop = 0;
  scrollHeight = 0;
  focusOptions: unknown = undefined;
  api: { open: () => void; close: () => void } | undefined = undefined;
  private text = "";
  private classes = new Set<string>();
  private attributes = new Map<string, string>();
  private listeners = new Map<string, Listener[]>();

  constructor(
    tag: string,
    private doc: FakeDocument,
  ) {
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return [...this.classes].join(" ");
  }

  set className(value: string) {
    this.classes = new Set(value.split(/\\s+/).filter(Boolean));
  }

  get classList() {
    const classes = this.classes;
    return {
      add: (...names: string[]) => {
        for (const name of names) classes.add(name);
      },
      remove: (...names: string[]) => {
        for (const name of names) classes.delete(name);
      },
      contains: (name: string) => classes.has(name),
      toggle: (name: string, force?: boolean) => {
        const on = force ?? !classes.has(name);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
    };
  }

  private get elementChildren(): FakeElement[] {
    return this.children.filter((child) => child.tagName !== "#TEXT");
  }

  get firstElementChild(): FakeElement | null {
    return this.elementChildren[0] ?? null;
  }

  get lastElementChild(): FakeElement | null {
    return this.elementChildren[this.elementChildren.length - 1] ?? null;
  }

  get nextElementSibling(): FakeElement | null {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.elementChildren;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.detachChildren();
    this.text = value;
  }

  private detachChildren() {
    for (const child of this.children) {
      child.parentNode = null;
      this.doc.clearFocusWithin(child);
    }
    this.children = [];
  }

  append(...items: (FakeElement | string)[]) {
    for (const item of items) {
      if (typeof item === "string") {
        const node = this.doc.createElement("#text");
        node.text = item;
        node.parentNode = this;
        this.children.push(node);
      } else {
        item.remove();
        item.parentNode = this;
        this.children.push(item);
      }
    }
  }

  prepend(item: FakeElement) {
    item.remove();
    item.parentNode = this;
    this.children.unshift(item);
  }

  insertBefore(item: FakeElement, ref: FakeElement | null) {
    item.remove();
    item.parentNode = this;
    if (ref === null) this.children.push(item);
    else {
      const at = this.children.indexOf(ref);
      if (at === -1) this.children.push(item);
      else this.children.splice(at, 0, item);
    }
  }

  after(item: FakeElement) {
    if (!this.parentNode) return;
    item.remove();
    const siblings = this.parentNode.children;
    siblings.splice(siblings.indexOf(this) + 1, 0, item);
    item.parentNode = this.parentNode;
  }

  replaceChildren(...items: (FakeElement | string)[]) {
    this.detachChildren();
    this.text = "";
    this.append(...items);
  }

  remove() {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    this.parentNode = null;
    parent.children = parent.children.filter((child) => child !== this);
    this.doc.clearFocusWithin(this);
  }

  contains(node: FakeElement | null): boolean {
    let current: FakeElement | null = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const on = force ?? !this.attributes.has(name);
    if (on) this.attributes.set(name, "");
    else this.attributes.delete(name);
    return on;
  }

  addEventListener(type: string, listener: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatchEvent(event: { type: string; [key: string]: unknown }): boolean {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) {
      (listener as (e: unknown) => void)(event);
    }
    return true;
  }

  focus(options?: unknown) {
    this.focusOptions = options;
    // Native focus behavior: focusing a newly focused element fires its focus
    // listeners synchronously, as a browser does.
    if (this.doc.activeElement === this) return;
    this.doc.activeElement = this;
    this.dispatchEvent({ type: "focus" });
  }

  blur() {
    if (this.doc.activeElement === this) this.doc.activeElement = null;
  }

  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, right: 120, bottom: 32, width: 120, height: 32, x: 0, y: 0 };
  }

  setPointerCapture() {}
  releasePointerCapture() {}

  matches(selector: string): boolean {
    const trimmed = selector.trim();
    if (trimmed.includes(",")) return trimmed.split(",").some((part) => this.matches(part));
    const childParts = trimmed.split(">").map((part) => part.trim());
    if (childParts.length === 2) {
      return (
        this.matches(childPart(childParts, 1)) &&
        (this.parentNode?.matches(childPart(childParts, 0)) ?? false)
      );
    }
    const parts = trimmed.split(/\\s+/);
    if (parts.length > 1) {
      if (!this.matches(parts[parts.length - 1] as string)) return false;
      let wanted = parts.length - 2;
      let current = this.parentNode;
      while (wanted >= 0 && current) {
        if (current.matches(parts[wanted] as string)) wanted--;
        current = current.parentNode;
      }
      return wanted < 0;
    }
    return this.matchesCompound(trimmed);
  }

  private matchesCompound(compound: string): boolean {
    const match = /^([a-zA-Z][\\w-]*)?((?:\\.[\\w-]+|\\[[^\\]]+\\])*)$/.exec(compound);
    if (!match) return false;
    if (match[1] && this.tagName !== match[1].toUpperCase()) return false;
    for (const part of match[2]?.match(/\\.[\\w-]+|\\[[^\\]]+\\]/g) ?? []) {
      if (part.startsWith(".")) {
        if (!this.classes.has(part.slice(1))) return false;
      } else {
        const attr = /^\\[([\\w-]+)(?:="([^"]*)")?\\]$/.exec(part);
        if (!attr) return false;
        const name = attr[1] as string;
        const bare = name.startsWith("data-") ? name.slice(5) : name;
        const camel = bare.replace(/-([a-z])/g, (_dash, ch: string) => ch.toUpperCase());
        const actual = this.attributes.get(name) ?? this.dataset[camel];
        if (actual === undefined) return false;
        if (attr[2] !== undefined && actual !== attr[2]) return false;
      }
    }
    return true;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  closest(selector: string): FakeElement | null {
    let current: FakeElement | null = this;
    while (current) {
      if (current.matches(selector)) return current;
      current = current.parentNode;
    }
    return null;
  }
}

function childPart(parts: string[], index: number): string {
  return parts[index] as string;
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  body: FakeElement;
  private byId = new Map<string, FakeElement>();
  private listeners = new Map<string, Listener[]>();

  constructor() {
    this.body = new FakeElement("body", this);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  register(id: string, element: FakeElement): FakeElement {
    this.byId.set(id, element);
    this.body.append(element);
    return element;
  }

  getElementById(id: string): FakeElement | null {
    const existing = this.byId.get(id);
    if (existing) return existing;
    return this.register(id, this.createElement("div"));
  }

  addEventListener(type: string, listener: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatchEvent(event: { type: string; [key: string]: unknown }): boolean {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) {
      (listener as (e: unknown) => void)(event);
    }
    return true;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.body.querySelectorAll(selector);
  }

  clearFocusWithin(root: FakeElement) {
    if (this.activeElement !== null && root.contains(this.activeElement)) {
      this.activeElement = null;
    }
  }
}

const globals = globalThis as unknown as Record<string, unknown>;
const T0 = 1800000000000;
const DAY = 86400000;
const storage = new Map<string, string>([
  ["orca-board:column-settings", JSON.stringify({ order: [], hidden: ["waiting"], hiddenBots: [] })],
]);
const fetchLog: string[] = [];
const historyUrls: string[] = [];
const scheduled: { callback: () => void }[] = [];

const doc = new FakeDocument();
const filterEl = doc.register("bot-filter", doc.createElement("ui-toggle-group"));
const allToggle = doc.createElement("ui-toggle");
allToggle.setAttribute("value", "*");
filterEl.append(allToggle);
const detailEl = doc.getElementById("detail") as FakeElement;
detailEl.api = {
  open: () => {
    detailEl.open = true;
  },
  close: () => {
    detailEl.open = false;
  },
};
doc.getElementById("search-panel");
(doc.getElementById("search-panel") as FakeElement).hidden = true;
(doc.getElementById("decisions-view") as FakeElement).hidden = true;
(doc.getElementById("orphans-view") as FakeElement).hidden = true;
(doc.getElementById("snoozed-panel") as FakeElement).hidden = true;
(doc.getElementById("columns-panel") as FakeElement).hidden = true;
(doc.getElementById("hide-bots-panel") as FakeElement).hidden = true;

function makeItem(over: Record<string, unknown>) {
  return {
    id: "itm",
    number: null,
    title: "Card",
    status: "planned",
    owner: "atlas",
    assignee: null,
    assigneeKind: null,
    doneMeans: null,
    description: null,
    snoozedUntil: null,
    changedAt: T0 - 3600000,
    createdAt: T0 - DAY,
    closedAt: null,
    pr: null,
    questions: [],
    wait: null,
    ...over,
  };
}

const itemsPayload = {
  ok: true,
  fetchedAt: T0,
  items: [
    makeItem({
      id: "itm_104",
      number: 104,
      title: "Upgrade the image pipeline",
      status: "done",
      changedAt: T0 - 3600000,
      closedAt: T0 - 3600000,
      pr: { number: 201, url: "https://github.com/acme/web/pull/201" },
    }),
    makeItem({
      id: "itm_106",
      number: 106,
      title: "Migrate old analytics",
      status: "done",
      changedAt: T0 - 12 * DAY,
      closedAt: T0 - 12 * DAY,
    }),
    makeItem({
      id: "itm_105",
      number: 105,
      title: "Rename the beta flag",
      status: "canceled",
      changedAt: T0 - 2 * DAY,
      closedAt: T0 - 2 * DAY,
    }),
    makeItem({
      id: "itm_102",
      number: 102,
      title: "Fix login redirect",
      changedAt: T0 - 7200000,
      workers: [
        {
          dispatchId: "ctx_latest",
          agent: "opencode",
          title: "Stub work",
          state: "running",
          stateLabel: "Running",
          note: null,
          noteAt: null,
          reportSubject: null,
          reportBody: null,
          reason: null,
          startedAt: T0 - 7200000,
          settledAt: null,
          pr: null,
        },
      ],
    }),
    makeItem({
      id: "itm_snoozed",
      number: 107,
      title: "Snoozed stub card",
      status: "planned",
      snoozedUntil: T0 + 3 * 3600000,
      changedAt: T0 - 3600000,
    }),
    makeItem({
      id: "itm_201",
      number: 201,
      title: "Choose a host for the docs site",
      owner: "nova",
      changedAt: T0 - 10800000,
    }),
    makeItem({
      id: "itm_202",
      number: 202,
      title: "Write the v2 changelog",
      status: "waiting",
      changedAt: T0 - 14400000,
    }),
  ],
};

const detailPayload = {
  ok: true,
  item: {
    id: "itm_106",
    title: "Migrate old analytics",
    status: "done",
    statusLabel: "Done",
    number: 106,
    owner: "atlas",
    assignee: null,
    changedAt: T0 - 12 * DAY,
    closeNote: "Shipped to production.",
    doneMeans: "Old events are in the new store.",
    description: null,
    dependencies: {
      prerequisites: [],
      unsatisfied: [],
      blockedBy: null,
      blockedLabel: null,
      loop: false,
      invalid: false,
      snoozed: false,
      readyNext: false,
    },
    questions: [],
    wait: null,
    version: 3,
    prs: [],
    links: [],
    history: [
      {
        id: "e1",
        kind: "created",
        author: "atlas",
        authorKind: "bot",
        at: T0 - 13 * DAY,
        text: "Created in Planned.",
      },
      {
        id: "e2",
        kind: "status",
        author: "atlas",
        authorKind: "bot",
        at: T0 - 12 * DAY,
        text: "In progress \\u2192 Done: Shipped to production.",
      },
    ],
  },
};

let orphansPayload: unknown = undefined;

const detailPayload102 = {
  ok: true,
  item: {
    ...detailPayload.item,
    id: "itm_102",
    title: "Fix login redirect",
    status: "planned",
    statusLabel: "Planned",
    number: 102,
    closeNote: null,
    doneMeans: null,
    history: [
      {
        id: "e1",
        kind: "created",
        author: "atlas",
        authorKind: "bot",
        at: T0 - 13 * DAY,
        text: "Created in Planned.",
      },
    ],
  },
};

function bodyFor(url: string) {
  const path = url.split("?")[0];
  if (path === "/api/items")
    return orphansPayload === undefined ? itemsPayload : { ...itemsPayload, orphans: orphansPayload };
  if (path === "/api/items/itm_102") return detailPayload102;
  if (path === "/api/items/itm_106") return detailPayload;
  if (url === "/api/messages") return { ok: true, messages: [], fetchedAt: T0 };
  throw new Error("unexpected read " + url);
}

globals.document = doc;
globals.window = {
  innerWidth: 1280,
  innerHeight: 900,
  scrollY: 55,
  scrollTo: () => {},
  scrollBy: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  getSelection: () => ({ toString: () => "" }),
};
globals.localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
};
globals.location = { search: "", pathname: "/", hash: "" };
globals.history = {
  replaceState: (_state: unknown, _title: string, url: string) => {
    historyUrls.push(url);
  },
};
globals.customElements = {
  whenDefined: async () => {},
  define: () => {},
  get: () => undefined,
};
globals.HTMLElement = class HTMLElement {};
globals.HTMLButtonElement = class HTMLButtonElement {};
globals.HTMLInputElement = class HTMLInputElement {};
globals.HTMLSelectElement = class HTMLSelectElement {};
globals.HTMLTextAreaElement = class HTMLTextAreaElement {};
globals.HTMLFormElement = class HTMLFormElement {};
globals.CSS = { escape: (value: string) => value };
globals.fetch = async (url: string) => {
  fetchLog.push(url);
  return { ok: true, status: 200, json: async () => bodyFor(url) };
};
globals.setTimeout = (callback: () => void) => {
  scheduled.push({ callback });
  return scheduled.length;
};
globals.clearTimeout = () => {};
globals.setInterval = (callback: () => void) => {
  scheduled.push({ callback });
  return scheduled.length;
};
globals.clearInterval = () => {};
globals.requestAnimationFrame = () => 0;
globals.getComputedStyle = () => ({ lineHeight: "21.75px", fontSize: "15px" });
Date.now = () => T0;

mock.module("@ui-sdk/web/avatar", () => ({}));
mock.module("@ui-sdk/web/collapsible", () => ({}));
mock.module("@ui-sdk/web/dialog", () => ({}));
mock.module("@ui-sdk/web/toggle", () => ({}));

function check(label: string, actual: unknown, expected: unknown) {
  if (actual !== expected) {
    throw new Error(label + ": expected " + JSON.stringify(expected) + " got " + JSON.stringify(actual));
  }
}

async function flush() {
  for (let i = 0; i < 60; i++) await Promise.resolve();
}

const byId = (id: string) => doc.getElementById(id) as FakeElement;
const click = { type: "click", preventDefault() {}, stopPropagation() {} };

function section(key: string): FakeElement {
  const found = byId("board").querySelector('section[data-key="' + key + '"]');
  if (!found) throw new Error("no section for " + key);
  return found;
}

function sectionKeys(): string[] {
  return byId("board")
    .querySelectorAll("section.column")
    .map((node) => node.dataset.key ?? "");
}

const countOf = (key: string) => section(key).dataset.count ?? "";

try {
  await import("__MAIN_PATH__");
  await flush();
  check("boot first read", fetchLog[0], "/api/items");
  check("boot done count", countOf("done"), "1");
  check("boot planned count", countOf("planned"), "2");
  check("boot waiting hidden", sectionKeys().includes("waiting"), false);
  console.log("STEP boot done=1 planned=2 waiting=hidden");

  byId("bot-filter").dispatchEvent({
    type: "valuechange",
    detail: { value: ["atlas"] },
    preventDefault() {},
  });
  await flush();
  check("filter planned count", countOf("planned"), "1");
  check("filter stored bots", storage.get("orca-board:bots"), JSON.stringify(["atlas"]));
  if (!(historyUrls[historyUrls.length - 1] ?? "").includes("bot=atlas")) {
    throw new Error("filter url missing bot=atlas: " + historyUrls.join(","));
  }
  console.log("STEP filter atlas planned=1 url=bot=atlas");

  const clearButton = section("done").querySelector(".column-clear");
  if (!clearButton) throw new Error("no Clear button in the Done section");
  clearButton.dispatchEvent(click);
  await flush();
  check("clear done count", countOf("done"), "0");
  const clearedJson = storage.get("orca-board:done-cleared") ?? "";
  if (!clearedJson.includes("itm_104")) throw new Error("clear state missing fresh done id: " + clearedJson);
  const urlAfterClear = historyUrls[historyUrls.length - 1] ?? "";
  console.log("STEP clear done=0");

  const board = byId("board");
  board.scrollLeft = 137;
  board.scrollTop = 42;

  const searchInput = byId("board-search");
  function typeSearch(value: string) {
    searchInput.value = value;
    searchInput.dispatchEvent({ type: "input" });
  }
  searchInput.focus();
  typeSearch("login");
  await flush();
  check("no search panel over the board", byId("search-panel").hidden, true);
  check("login filtered planned", countOf("planned"), "1");
  check("login filtered done", countOf("done"), "0");
  if (!board.textContent.includes("Fix login redirect")) {
    throw new Error("matching card missing from the filtered board");
  }
  if (board.textContent.includes("Choose a host")) {
    throw new Error("non-matching card still on the filtered board");
  }
  console.log("STEP search-filters-in-place");

  searchInput.selectionStart = 2;
  searchInput.selectionEnd = 2;
  typeSearch("login");
  await flush();
  check("focus kept mid-type", doc.activeElement === searchInput, true);
  check("caret kept mid-type", searchInput.selectionStart, 2);
  check("value kept mid-type", searchInput.value, "login");
  console.log("STEP search-caret-kept");

  // The bot chips and the search text intersect, in both directions.
  typeSearch("host");
  await flush();
  check("host under atlas chip", countOf("planned"), "0");
  byId("bot-filter").dispatchEvent({
    type: "valuechange",
    detail: { value: ["*"] },
    preventDefault() {},
  });
  await flush();
  check("host under all chips", countOf("planned"), "1");
  check("host focus kept across chip toggle", doc.activeElement === searchInput, true);
  byId("bot-filter").dispatchEvent({
    type: "valuechange",
    detail: { value: ["atlas"] },
    preventDefault() {},
  });
  await flush();
  check("host under atlas again", countOf("planned"), "0");
  console.log("STEP search-intersects-bot-chip");

  typeSearch("zzzqqq");
  await flush();
  check("no-match planned", countOf("planned"), "0");
  check("no-match done", countOf("done"), "0");
  check("no-match in progress", countOf("in_progress"), "0");
  check("no-match needs you", countOf("needs_you"), "0");
  check("no-match planned empty line shown", section("planned").querySelector(".empty")?.hidden, false);
  console.log("STEP search-no-match-empty");

  // Finished work beyond the visible window is out of search scope now: the
  // old closed card is loaded, but no query brings it onto the board.
  typeSearch("106");
  await flush();
  check("finished planned", countOf("planned"), "0");
  check("finished done", countOf("done"), "0");
  if (board.textContent.includes("Migrate old analytics")) {
    throw new Error("finished card beyond the window appeared from search");
  }
  console.log("STEP search-finished-not-in-scope");

  // Opening a card from the filtered board and closing returns to the
  // filtered board exactly: query, counts, clear state, filter, scroll.
  typeSearch("login");
  await flush();
  check("login filtered before open", countOf("planned"), "1");
  const loginCard = board.querySelector('.card[data-id="itm_102"]');
  if (!loginCard) throw new Error("filtered card itm_102 missing from the board");
  board.dispatchEvent({
    type: "click",
    target: loginCard,
    preventDefault() {},
    stopPropagation() {},
  });
  await flush();
  if (!fetchLog.some((entry) => entry.startsWith("/api/items/itm_102"))) {
    throw new Error("opening the card made no detail read: " + fetchLog.join(","));
  }
  check("detail title", byId("detail-title").textContent, "Fix login redirect");
  check("detail open", detailEl.open, true);
  const readsAtOpen = fetchLog.length;
  console.log("STEP open-card-from-filtered detail-read");

  doc.dispatchEvent({ type: "pointerdown", target: byId("detail-body") });
  await flush();
  check("query kept while details open", searchInput.value, "login");
  console.log("STEP query-kept-in-detail");

  detailEl.open = false;
  detailEl.dispatchEvent({ type: "openchangecomplete", detail: { value: false } });
  await flush();
  check("query retained after return", searchInput.value, "login");
  check("still filtered after return", countOf("planned"), "1");
  check("clear state unchanged", storage.get("orca-board:done-cleared"), clearedJson);
  check("bots unchanged", storage.get("orca-board:bots"), JSON.stringify(["atlas"]));
  check("url unchanged", historyUrls[historyUrls.length - 1] ?? "", urlAfterClear);
  check("done window unchanged", countOf("done"), "0");
  check("waiting still hidden", sectionKeys().includes("waiting"), false);
  check("board scrollLeft", board.scrollLeft, 137);
  check("board scrollTop", board.scrollTop, 42);
  check("window scrollY", (globals.window as { scrollY: number }).scrollY, 55);
  check("no reads on return", fetchLog.length, readsAtOpen);
  check("focus on returned card", (doc.activeElement as FakeElement | null)?.closest(".card")?.dataset.id, "itm_102");
  console.log("STEP return-to-filtered-board clear=unchanged filter=atlas window=done0 hidden=waiting scroll=137,42");

  // Escape away from the box keeps the query; Escape in the box clears it
  // and restores exactly what the other filters show.
  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  check("escape from card keeps query", searchInput.value, "login");
  searchInput.focus();
  typeSearch("host");
  await flush();
  check("host filtered planned", countOf("planned"), "0");
  check("focus in box while typing host", doc.activeElement === searchInput, true);
  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  check("escape in box clears query", searchInput.value, "");
  check("escape restores other-filter planned", countOf("planned"), "1");
  check("escape keeps focus in box", doc.activeElement === searchInput, true);
  console.log("STEP escape-in-box-clears-restores");

  // A lone # matches nothing while a number is being typed; clearing the
  // text restores the board.
  typeSearch("#");
  await flush();
  check("lone hash planned", countOf("planned"), "0");
  typeSearch("");
  await flush();
  check("cleared planned restored", countOf("planned"), "1");
  console.log("STEP lone-hash-and-clear-restore");

  // Workers without a card, through the same real entry: absent, incomplete,
  // and complete payloads in turn, then peer switching with the board intact.
  const orphansCount = () => byId("orphans-count").textContent;
  const orphansAria = () => byId("orphans-open").getAttribute("aria-label") ?? "";
  check("absent badge", orphansCount(), "…");
  if (!orphansAria().includes("not yet known")) {
    throw new Error("absent aria should say not yet known: " + orphansAria());
  }
  byId("orphans-open").dispatchEvent(click);
  await flush();
  check("absent view open", byId("orphans-view").hidden, false);
  if (!byId("orphans-list").textContent.includes("Checking for running workers")) {
    throw new Error("absent view should say checking: " + byId("orphans-list").textContent);
  }
  byId("orphans-close").dispatchEvent(click);
  await flush();
  check("absent close board back", byId("board").hidden, false);
  console.log("STEP workers-absent checking-not-zero");

  const orphanRow = {
    dispatchId: "ctx_orphan",
    bot: "atlas",
    agent: "opencode",
    title: "No card work",
    state: "working",
    startedAt: T0 - 3600000,
    pr: null,
    source: "Home",
    workspace: "stub-ws",
    server: "srv-1",
  };
  orphansPayload = {
    complete: false,
    orphans: [orphanRow],
    incompleteBots: ["nova"],
    comparedAt: T0 - 120000,
    pending: true,
  };
  byId("board-refresh").dispatchEvent(click);
  await flush();
  check("incomplete badge", orphansCount(), "1…");
  byId("orphans-open").dispatchEvent(click);
  await flush();
  // The fake DOM registers the list flat under the body, so read the list
  // element itself.
  const incompleteText =
    byId("orphans-list").textContent + " " + byId("orphans-open").textContent + " " + orphansAria();
  if (!incompleteText.includes("did not finish for nova")) {
    throw new Error("incomplete banner missing nova: " + incompleteText);
  }
  if (!incompleteText.includes("No card work")) {
    throw new Error("incomplete view missing found orphan: " + incompleteText);
  }
  if (!incompleteText.includes("Source: Home") || !incompleteText.includes("Workspace: stub-ws")) {
    throw new Error("incomplete row missing source/workspace: " + incompleteText);
  }
  if (incompleteText.includes("No running workers without a card.")) {
    throw new Error("incomplete view showed an all-clear: " + incompleteText);
  }
  if (incompleteText.toLowerCase().includes("total")) {
    throw new Error("incomplete view showed a total: " + incompleteText);
  }
  if (!byId("orphans-list").textContent.includes("Checking again for newer results.")) {
    throw new Error("pending retained report not shown: " + byId("orphans-list").textContent);
  }
  if (!byId("orphans-list").textContent.includes("Checked")) {
    throw new Error("checked time not shown: " + byId("orphans-list").textContent);
  }
  byId("orphans-close").dispatchEvent(click);
  await flush();
  check("incomplete close board back", byId("board").hidden, false);
  console.log("STEP workers-incomplete banner badge-pending-checked");

  orphansPayload = {
    complete: true,
    orphans: [orphanRow],
    total: 1,
    incompleteBots: [],
    comparedAt: T0,
    pending: false,
  };
  byId("board-refresh").dispatchEvent(click);
  await flush();
  check("complete badge", orphansCount(), "1");
  byId("orphans-open").dispatchEvent(click);
  await flush();
  check("complete rows", byId("orphans-list").querySelectorAll(".orphan-row").length, 1);
  if (byId("orphans-list").textContent.includes("Checking again")) {
    throw new Error("fresh report still pending: " + byId("orphans-list").textContent);
  }
  byId("orphans-close").dispatchEvent(click);
  await flush();
  console.log("STEP workers-complete badge-total");

  // Peer switching: every header view closes the others through restore, and
  // closing returns to the board with filter, columns, counts, scroll, and
  // focus intact.
  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  check("search closed before peers", byId("search-panel").hidden, true);
  const card102Button = byId("board").querySelector(
    '.card[data-id="itm_102"] button.card-open',
  ) as FakeElement | null;
  if (!card102Button) throw new Error("no card button for itm_102");
  board.scrollLeft = 137;
  board.scrollTop = 42;
  card102Button.focus();
  byId("orphans-open").dispatchEvent(click);
  await flush();
  check("workers over board", byId("board").hidden, true);
  check("snoozed enabled under workers", byId("snoozed-open").disabled, false);
  check("search enabled under workers", byId("board-search").disabled, false);
  byId("snoozed-open").dispatchEvent(click);
  await flush();
  check("workers hidden after snoozed", byId("orphans-view").hidden, true);
  check("board back after snoozed", byId("board").hidden, false);
  check("snoozed panel open", byId("snoozed-panel").hidden, false);
  if (!byId("snoozed-list").textContent.includes("Snoozed stub card")) {
    throw new Error("snoozed panel missing card: " + byId("snoozed-list").textContent);
  }
  console.log("STEP peer workers-to-snoozed");
  byId("orphans-open").dispatchEvent(click);
  await flush();
  check("snoozed hidden after workers", byId("snoozed-panel").hidden, true);
  check("workers open again", byId("orphans-view").hidden, false);
  console.log("STEP peer snoozed-to-workers");
  const peerSearch = byId("board-search");
  peerSearch.focus();
  peerSearch.value = "Migrate";
  peerSearch.dispatchEvent({ type: "input" });
  await flush();
  check("workers hidden after search", byId("orphans-view").hidden, true);
  check("board back after search", byId("board").hidden, false);
  check("no search panel after search", byId("search-panel").hidden, true);
  check("board filtered under search", countOf("planned"), "0");
  check("focus back in search", doc.activeElement === peerSearch, true);
  console.log("STEP peer workers-to-searchbox");
  card102Button.focus();
  byId("orphans-open").dispatchEvent(click);
  await flush();
  check("no search panel after workers", byId("search-panel").hidden, true);
  check("workers open over filtered board", byId("orphans-view").hidden, false);
  check("query kept under workers", peerSearch.value, "Migrate");
  console.log("STEP peer searchbox-to-workers");
  byId("orphans-close").dispatchEvent(click);
  await flush();
  check("final board visible", byId("board").hidden, false);
  check("final decisions hidden", byId("decisions-view").hidden, true);
  check("final orphans hidden", byId("orphans-view").hidden, true);
  check("final snoozed hidden", byId("snoozed-panel").hidden, true);
  check("final no search panel", byId("search-panel").hidden, true);
  check("final scrollLeft", board.scrollLeft, 137);
  check("final scrollTop", board.scrollTop, 42);
  check("final window scrollY", (globals.window as { scrollY: number }).scrollY, 55);
  check("final planned count still filtered", countOf("planned"), "0");
  check("final query retained", peerSearch.value, "Migrate");
  check("final waiting hidden", sectionKeys().includes("waiting"), false);
  check("final done count", countOf("done"), "0");
  check("final snoozed label", byId("snoozed-open").textContent, "Snoozed 1");
  check("final decisions count", byId("decisions-count").textContent, "0");
  check("final workers badge", orphansCount(), "1");
  const restoredFocus = doc.activeElement as FakeElement | null;
  // The saved card is filtered out by the retained query, so no card takes
  // focus on return; the column head is the render's fallback.
  check("final focus not on filtered-out card", restoredFocus?.closest(".card")?.dataset.id, undefined);
  console.log("STEP peer-restore board-intact");
  peerSearch.focus();
  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  check("query cleared for matrix", peerSearch.value, "");
  check("planned restored for matrix", countOf("planned"), "1");
  console.log("STEP peer-restore search-cleared");

  // The full ordered peer matrix among workers, decisions, and snoozed:
  // every switch leaves exactly one peer open, then close and Escape each
  // restore the board for its view. The search box is not a peer view: it
  // filters the board in place, and typing in it closes any open peer
  // (asserted above), so it takes no part in this matrix.
  const peerNames = ["workers", "decisions", "snoozed"];
  function openPeer(name: string) {
    if (name === "workers") byId("orphans-open").dispatchEvent(click);
    else if (name === "decisions") byId("decisions-open").dispatchEvent(click);
    else byId("snoozed-open").dispatchEvent(click);
  }
  function onlyPeer(): string {
    const open: string[] = [];
    if (!byId("orphans-view").hidden) open.push("workers");
    if (!byId("decisions-view").hidden) open.push("decisions");
    if (!byId("snoozed-panel").hidden) open.push("snoozed");
    return open.join(",");
  }
  function checkOnlyPeer(name: string) {
    check("only peer is " + name, onlyPeer(), name);
    check(
      "board hidden for " + name,
      byId("board").hidden,
      name === "workers" || name === "decisions",
    );
  }
  function resetBoardState() {
    board.scrollLeft = 137;
    board.scrollTop = 42;
    // Re-query the live card button: a filtered render may have replaced
    // the node captured earlier, and focusing a detached node captures
    // no card for the peer views to return to.
    const liveButton = board.querySelector(
      '.card[data-id="itm_102"] button.card-open',
    ) as FakeElement | null;
    liveButton?.focus();
  }
  function checkBoardIntact(label: string) {
    check(label + " planned", countOf("planned"), "1");
    check(label + " waiting hidden", sectionKeys().includes("waiting"), false);
    check(label + " done", countOf("done"), "0");
    check(label + " snoozed label", byId("snoozed-open").textContent, "Snoozed 1");
    check(label + " decisions count", byId("decisions-count").textContent, "0");
    check(label + " workers badge", orphansCount(), "1");
    check(label + " scrollLeft", board.scrollLeft, 137);
    check(label + " scrollTop", board.scrollTop, 42);
  }
  const escapeKey = () => doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });

  for (const from of peerNames) {
    for (const to of peerNames) {
      if (from === to) continue;
      // The snoozed picker toggles on click, so do not reopen it when the
      // previous switch already left it open.
      if (onlyPeer() !== from) {
        openPeer(from);
        await flush();
      }
      checkOnlyPeer(from);
      openPeer(to);
      await flush();
      checkOnlyPeer(to);
      console.log("STEP switch " + from + "-to-" + to);
    }
  }
  console.log("STEP peer-matrix all-six");

  // Close the matrix's last open peer first, so the board is back and the
  // reset focus below is the card the workers view captures on open.
  byId("decisions-close").dispatchEvent(click);
  await flush();
  resetBoardState();
  openPeer("workers");
  await flush();
  checkOnlyPeer("workers");
  byId("orphans-close").dispatchEvent(click);
  await flush();
  check("workers close board", byId("board").hidden, false);
  checkBoardIntact("workers-close");
  check("workers close focus", (doc.activeElement as FakeElement | null)?.closest(".card")?.dataset.id, "itm_102");
  console.log("STEP workers-close restore");

  resetBoardState();
  openPeer("workers");
  await flush();
  checkOnlyPeer("workers");
  escapeKey();
  await flush();
  check("workers escape board", byId("board").hidden, false);
  checkBoardIntact("workers-escape");
  check("workers escape focus", (doc.activeElement as FakeElement | null)?.closest(".card")?.dataset.id, "itm_102");
  console.log("STEP workers-escape restore");

  resetBoardState();
  openPeer("decisions");
  await flush();
  checkOnlyPeer("decisions");
  byId("decisions-close").dispatchEvent(click);
  await flush();
  check("decisions close board", byId("board").hidden, false);
  checkBoardIntact("decisions-close");
  check("decisions close focus", (doc.activeElement as FakeElement | null)?.closest(".card")?.dataset.id, "itm_102");
  console.log("STEP decisions-close restore");

  resetBoardState();
  openPeer("decisions");
  await flush();
  checkOnlyPeer("decisions");
  escapeKey();
  await flush();
  check("decisions escape board", byId("board").hidden, false);
  checkBoardIntact("decisions-escape");
  check("decisions escape focus", (doc.activeElement as FakeElement | null)?.closest(".card")?.dataset.id, "itm_102");
  console.log("STEP decisions-escape restore");

  resetBoardState();
  openPeer("snoozed");
  await flush();
  checkOnlyPeer("snoozed");
  escapeKey();
  await flush();
  check("snoozed escape panel closed", byId("snoozed-panel").hidden, true);
  check("snoozed escape focus button", doc.activeElement === byId("snoozed-open"), true);
  checkBoardIntact("snoozed-escape");
  console.log("STEP snoozed-escape restore");

  resetBoardState();
  const escapeSearch = byId("board-search");
  escapeSearch.focus();
  escapeSearch.value = "host";
  escapeSearch.dispatchEvent({ type: "input" });
  await flush();
  check("no peer open under search", onlyPeer(), "");
  check("host filtered before escape", countOf("planned"), "0");
  escapeKey();
  await flush();
  check("search escape clears query", escapeSearch.value, "");
  check("search escape focus input", doc.activeElement === escapeSearch, true);
  checkBoardIntact("search-escape");
  console.log("STEP search-escape restore");

  console.log("DONE");
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
}
`;

describe("header search and workers views through the real client entry", () => {
  test("in-place search and workers peer switches keep board state, filter, columns, counts, scroll, and focus", async () => {
    const dir = await mkdtemp(join(tmpdir(), "search-wiring-"));
    try {
      const driver = join(dir, "driver.ts");
      const mainPath = join(import.meta.dir, "../src/client/main.ts");
      await writeFile(driver, driverSource.replace("__MAIN_PATH__", mainPath));
      const proc = Bun.spawn([process.execPath, driver], {
        cwd: join(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, stderr || stdout).toBe(0);
      expect(stdout).toContain("STEP boot done=1 planned=2 waiting=hidden");
      expect(stdout).toContain("STEP filter atlas planned=1 url=bot=atlas");
      expect(stdout).toContain("STEP clear done=0");
      expect(stdout).toContain("STEP search-filters-in-place");
      expect(stdout).toContain("STEP search-caret-kept");
      expect(stdout).toContain("STEP search-intersects-bot-chip");
      expect(stdout).toContain("STEP search-no-match-empty");
      expect(stdout).toContain("STEP search-finished-not-in-scope");
      expect(stdout).toContain("STEP open-card-from-filtered detail-read");
      expect(stdout).toContain("STEP query-kept-in-detail");
      expect(stdout).toContain(
        "STEP return-to-filtered-board clear=unchanged filter=atlas window=done0 hidden=waiting scroll=137,42",
      );
      expect(stdout).toContain("STEP escape-in-box-clears-restores");
      expect(stdout).toContain("STEP lone-hash-and-clear-restore");
      expect(stdout).toContain("STEP workers-absent checking-not-zero");
      expect(stdout).toContain("STEP workers-incomplete banner badge-pending-checked");
      expect(stdout).toContain("STEP workers-complete badge-total");
      expect(stdout).toContain("STEP peer workers-to-snoozed");
      expect(stdout).toContain("STEP peer snoozed-to-workers");
      expect(stdout).toContain("STEP peer workers-to-searchbox");
      expect(stdout).toContain("STEP peer searchbox-to-workers");
      expect(stdout).toContain("STEP peer-restore board-intact");
      expect(stdout).toContain("STEP peer-restore search-cleared");
      expect(stdout).toContain("STEP switch workers-to-decisions");
      expect(stdout).toContain("STEP switch decisions-to-workers");
      expect(stdout).toContain("STEP switch workers-to-snoozed");
      expect(stdout).toContain("STEP switch snoozed-to-workers");
      expect(stdout).toContain("STEP switch decisions-to-snoozed");
      expect(stdout).toContain("STEP switch snoozed-to-decisions");
      expect(stdout).toContain("STEP peer-matrix all-six");
      expect(stdout).toContain("STEP workers-close restore");
      expect(stdout).toContain("STEP workers-escape restore");
      expect(stdout).toContain("STEP decisions-close restore");
      expect(stdout).toContain("STEP decisions-escape restore");
      expect(stdout).toContain("STEP snoozed-escape restore");
      expect(stdout).toContain("STEP search-escape restore");
      expect(stdout).toContain("DONE");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
