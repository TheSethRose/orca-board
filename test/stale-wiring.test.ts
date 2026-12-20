import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * End-to-end UI proof for the stale view lifecycle, through the real client
 * entry and the shipped index.html markup. Like the search wiring test, the
 * driver runs in a child Bun process so booting the real entry cannot bind
 * shared modules to this harness for later files, in any suite order. In the
 * child, the driver builds its DOM from the real page (nothing is invented
 * for ids the page does not carry), stubs reads routed by URL, fixes the
 * clock, then drives the real header buttons: the Stale count and days box,
 * opening a row and returning to the list, switching between Stale,
 * Decisions, and Snoozed in both orders, typing in the search box (which
 * filters the board in place and closes any open peer view), a non-default board state
 * (a bot filter set and a column hidden) intact on every close, and a
 * refresh while the stale list is open. Deleting the header button from the
 * markup or the stale wiring from the client entry fails this test.
 */
const driverSource = `
import { mock } from "bun:test";
import { readFileSync } from "node:fs";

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
    // A browser fires focus when an element gains it; mirror that here so
    // focus-driven listeners (the search box opening on focus) run in tests
    // the way they run live, including programmatic focus returns.
    if (this.doc.activeElement === this) return;
    this.doc.activeElement = this;
    this.dispatchEvent({ type: "focus" });
  }

  blur() {
    if (this.doc.activeElement === this) this.doc.activeElement = null;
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
    const stack: FakeElement[] = [this.body];
    while (stack.length) {
      const node = stack.pop() as FakeElement;
      if ((node as unknown as { _id?: string })._id === id) return node;
      for (const child of node.children) stack.push(child);
    }
    return null;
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


const INDEX_PATH = "__INDEX_PATH__";

/**
 * Builds the fake tree from the shipped index.html: elements, attributes,
 * hidden flags, input values, and text, with the body children moved under
 * the fake document body. Nothing is invented for ids the page does not
 * carry, so deleting markup the entry needs fails the boot below.
 */
function buildFromMarkup(doc: FakeDocument, html: string) {
  const VOID_TAGS = new Set(["meta", "link", "input", "br", "hr", "img"]);
  const root = doc.createElement("html");
  const stack: FakeElement[] = [root];
  const tokenRe =
    /<!--[\\s\\S]*?-->|<!doctype[^>]*>|<(\\/?)([a-zA-Z][\\w-]*)((?:\\s+[a-zA-Z][\\w-]*(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+))?)*)\\s*(\\/?)>|([^<]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    const text = match[5];
    if (text !== undefined) {
      const trimmed = text.trim();
      if (trimmed) (stack[stack.length - 1] as FakeElement).append(trimmed);
      continue;
    }
    const tagRaw = match[2];
    if (!tagRaw) continue;
    const tag = tagRaw.toLowerCase();
    if (match[1] === "/") {
      for (let i = stack.length - 1; i > 0; i--) {
        if ((stack[i] as FakeElement).tagName.toLowerCase() === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const element = doc.createElement(tag);
    const attrsRaw = match[3] ?? "";
    const attrRe = /([a-zA-Z][\\w-]*)(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+)))?/g;
    let attr: RegExpExecArray | null;
    while ((attr = attrRe.exec(attrsRaw)) !== null) {
      const name = (attr[1] as string).toLowerCase();
      const value = attr[2] ?? attr[3] ?? attr[4] ?? "";
      element.setAttribute(name, value);
      if (name === "id") (element as unknown as { _id: string })._id = value;
      if (name === "class") element.className = value;
      if (name === "hidden") element.hidden = true;
      if (name === "value") element.value = value;
    }
    (stack[stack.length - 1] as FakeElement).append(element);
    if (!VOID_TAGS.has(tag) && match[4] !== "/") stack.push(element);
  }
  let body: FakeElement | null = null;
  const walk: FakeElement[] = [root];
  while (walk.length) {
    const node = walk.pop() as FakeElement;
    if (node.tagName.toLowerCase() === "body") {
      body = node;
      break;
    }
    for (const child of node.children) walk.push(child);
  }
  if (!body) throw new Error("index.html carries no body element");
  for (const child of [...body.children]) doc.body.append(child);
}

const doc = new FakeDocument();
buildFromMarkup(doc, readFileSync(INDEX_PATH, "utf8"));
const detailEl = doc.getElementById("detail") as FakeElement;
detailEl.api = {
  open: () => {
    detailEl.open = true;
  },
  close: () => {
    detailEl.open = false;
  },
};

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
    lastActivityAt: null,
    createdAt: T0 - DAY,
    closedAt: null,
    pr: null,
    questions: [],
    wait: null,
    ...over,
  };
}

const runningWorker = {
    dispatchId: "ctx_live",
    agent: "opencode",
    title: "Live work",
    state: "running",
    stateLabel: "Running",
    note: "Still running",
    noteAt: T0 - 20 * DAY,
    reportSubject: null,
    reportBody: null,
    reason: null,
    startedAt: T0 - 20 * DAY,
    settledAt: null,
    pr: null,
  };

let itemsPayload = {
  ok: true,
  fetchedAt: T0,
  items: [
    makeItem({
      id: "itm_stale",
      number: 202,
      title: "Forgotten login work",
      status: "in_progress",
      changedAt: T0 - 12 * DAY,
      lastActivityAt: T0 - 12 * DAY,
      createdAt: T0 - 20 * DAY,
    }),
    makeItem({
      id: "itm_created",
      number: 203,
      title: "Made long ago, never touched since",
      status: "planned",
      owner: "nova",
      changedAt: T0 - 30 * DAY,
      createdAt: T0 - 30 * DAY,
      lastActivityAt: null,
    }),
    makeItem({
      id: "itm_live",
      number: 204,
      title: "Live worker old card",
      status: "in_progress",
      changedAt: T0 - 20 * DAY,
      lastActivityAt: T0 - 20 * DAY,
      createdAt: T0 - 22 * DAY,
      workers: [runningWorker],
    }),
    makeItem({
      id: "itm_needs",
      number: 205,
      title: "Needs you decision",
      status: "needs_you",
      owner: "nova",
      changedAt: T0 - 20 * DAY,
      lastActivityAt: T0 - 20 * DAY,
      createdAt: T0 - 21 * DAY,
    }),
    makeItem({
      id: "itm_snoozed",
      number: 206,
      title: "Snoozed future card",
      status: "planned",
      owner: "atlas",
      snoozedUntil: T0 + DAY,
      changedAt: T0 - 2 * DAY,
      lastActivityAt: T0 - 2 * DAY,
      createdAt: T0 - 3 * DAY,
    }),
  ],
};

const detailPayload = {
  ok: true,
  item: {
    id: "itm_stale",
    title: "Forgotten login work",
    status: "in_progress",
    statusLabel: "In progress",
    number: 202,
    owner: "atlas",
    assignee: null,
    changedAt: T0 - 12 * DAY,
    closeNote: null,
    doneMeans: "Login returns to the page you came from.",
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
    workers: null,
    version: 1,
    prs: [],
    links: [],
    history: [
      {
        id: "e1",
        kind: "created",
        author: "atlas",
        authorKind: "bot",
        at: T0 - 20 * DAY,
        text: "Created in Planned.",
      },
    ],
  },
};

function bodyFor(url: string) {
  if (url === "/api/items") return itemsPayload;
  if (url.startsWith("/api/items/itm_stale")) return detailPayload;
  if (url === "/api/messages") return { ok: true, messages: [], fetchedAt: T0 };
  throw new Error("unexpected read " + url);
}

globals.document = doc;
globals.window = {
  innerWidth: 1280,
  innerHeight: 900,
  scrollY: 55,
  scrollTo: (_x: number, y: number) => {
    (globals.window as { scrollY: number }).scrollY = y;
  },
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

const byId = (id: string) => {
  const found = doc.getElementById(id);
  if (!found) throw new Error("missing element #" + id + " in the real markup");
  return found;
};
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
  const bootStaleButton = byId("stale-open");
  check("stale button tag from markup", bootStaleButton.tagName.toUpperCase(), "BUTTON");
  if (!bootStaleButton.textContent.includes("Stale")) throw new Error("header button lost its Stale label: " + bootStaleButton.textContent);
  check("stale count at boot", byId("stale-count").textContent, "1");
  check("decisions count at boot", byId("decisions-count").textContent, "1");
  if (!byId("snoozed-open").textContent.includes("Snoozed 1")) throw new Error("snoozed count at boot: " + byId("snoozed-open").textContent);
  check("stale hidden at boot", byId("stale-view").hidden, true);
  check("decisions hidden at boot", byId("decisions-view").hidden, true);
  check("no search panel at boot", doc.getElementById("search-panel") === null, true);
  check("snoozed hidden at boot", byId("snoozed-panel").hidden, true);
  check("waiting column hidden at boot", sectionKeys().includes("waiting"), false);
  check("planned count at boot", countOf("planned"), "1");
  console.log("STEP boot real-markup stale=1 decisions=1 snoozed=1");

  // Non-default board state goes on before any view opens: an Atlas bot
  // filter over a hidden Waiting column, asserted on every close below.
  byId("bot-filter").dispatchEvent({
    type: "valuechange",
    detail: { value: ["atlas"] },
    preventDefault() {},
  });
  await flush();
  check("filter stored bots", storage.get("orca-board:bots"), JSON.stringify(["atlas"]));
  check("planned count under atlas filter", countOf("planned"), "0");
  check("in progress count under atlas filter", countOf("in_progress"), "2");
  check("waiting still hidden under filter", sectionKeys().includes("waiting"), false);
  check("stale count stays global under filter", byId("stale-count").textContent, "1");
  console.log("STEP filter-set-atlas planned=0 in-progress=2");

  const board = byId("board");
  const firstCard = board.querySelector(".card");
  const firstCardId = firstCard?.dataset.id ?? "";
  const firstCardButton = firstCard?.querySelector(".card-open");
  if (!firstCardButton) throw new Error("no card button on the board at boot");
  firstCardButton.focus();
  board.scrollLeft = 137;
  board.scrollTop = 42;

  function checkBoardIntact(label: string) {
    check(label + " board visible", board.hidden, false);
    check(label + " stale hidden", byId("stale-view").hidden, true);
    check(label + " decisions hidden", byId("decisions-view").hidden, true);
    check(label + " no search panel", doc.getElementById("search-panel") === null, true);
    check(label + " snoozed hidden", byId("snoozed-panel").hidden, true);
    check(label + " board scrollLeft", board.scrollLeft, 137);
    check(label + " board scrollTop", board.scrollTop, 42);
    check(label + " window scroll", (globals.window as { scrollY: number }).scrollY, 55);
    check(label + " waiting still hidden", sectionKeys().includes("waiting"), false);
    check(label + " stale count intact", byId("stale-count").textContent, "1");
    check(label + " filter intact", storage.get("orca-board:bots"), JSON.stringify(["atlas"]));
    check(label + " planned count intact", countOf("planned"), "0");
    check(label + " in progress count intact", countOf("in_progress"), "2");
  }

  byId("stale-open").dispatchEvent(click);
  await flush();
  check("stale open", byId("stale-view").hidden, false);
  check("board hidden under stale", board.hidden, true);
  check("decisions still hidden", byId("decisions-view").hidden, true);
  check("days box at boot setting", byId("stale-days").value, "7");
  const staleText = byId("stale-list").textContent;
  if (!staleText.includes("Forgotten login work")) throw new Error("stale list missing the genuine-activity card: " + staleText);
  if (!staleText.includes("Last activity 12d ago")) throw new Error("stale row missing last activity age: " + staleText);
  if (staleText.includes("Live worker old card")) throw new Error("live worker card in stale list: " + staleText);
  if (staleText.includes("Made long ago")) throw new Error("creation-only card in stale list: " + staleText);
  if (staleText.includes("Needs you decision")) throw new Error("needs you card in stale list: " + staleText);
  if (staleText.includes("Snoozed future card")) throw new Error("current snooze card in stale list: " + staleText);
  console.log("STEP stale-open genuine-only");

  const staleRowButtons = byId("stale-list").querySelectorAll(".stale-open");
  check("stale rows", staleRowButtons.length, 1);
  (staleRowButtons[0] as FakeElement).dispatchEvent(click);
  await flush();
  if (!fetchLog.some((url) => url.startsWith("/api/items/itm_stale"))) throw new Error("opening the row made no detail read: " + fetchLog.join(","));
  check("detail open", detailEl.open, true);
  check("detail title", byId("detail-title").textContent, "Forgotten login work");
  console.log("STEP row-opens-details");

  detailEl.open = false;
  detailEl.dispatchEvent({ type: "openchangecomplete", detail: { value: false } });
  await flush();
  check("back in stale list", byId("stale-view").hidden, false);
  check("board still hidden after detail", board.hidden, true);
  check("focus back on stale row", (doc.activeElement as FakeElement | null)?.dataset?.id, "itm_stale");
  console.log("STEP detail-return-to-list");

  const daysInput = byId("stale-days");
  daysInput.value = "14";
  daysInput.dispatchEvent({ type: "change" });
  await flush();
  check("days persisted 14", storage.get("orca-board:stale-days"), "14");
  check("stale count at 14 days", byId("stale-count").textContent, "0");
  if (!byId("stale-list").textContent.includes("Nothing is stale")) throw new Error("14-day list should say nothing is stale: " + byId("stale-list").textContent);
  daysInput.value = "0";
  daysInput.dispatchEvent({ type: "change" });
  await flush();
  check("days persisted 0", storage.get("orca-board:stale-days"), "0");
  if (!byId("stale-list").textContent.includes("Stale view is off")) throw new Error("0-day list should say the view is off: " + byId("stale-list").textContent);
  daysInput.value = "7";
  daysInput.dispatchEvent({ type: "change" });
  await flush();
  check("stale count back at 7", byId("stale-count").textContent, "1");
  console.log("STEP days-persist-disable-enable");

  byId("decisions-open").dispatchEvent(click);
  await flush();
  check("decisions open after switch", byId("decisions-view").hidden, false);
  check("stale closed by switch", byId("stale-view").hidden, true);
  check("board still hidden under decisions", board.hidden, true);
  console.log("STEP stale-to-decisions");

  byId("decisions-close").dispatchEvent(click);
  await flush();
  checkBoardIntact("decisions close:");
  check("focus back on opening card", (doc.activeElement as FakeElement | null)?.closest(".card")?.dataset.id, firstCardId);
  console.log("STEP decisions-close-restores-board");

  byId("decisions-open").dispatchEvent(click);
  await flush();
  byId("stale-open").dispatchEvent(click);
  await flush();
  check("stale open after switch", byId("stale-view").hidden, false);
  check("decisions closed by switch", byId("decisions-view").hidden, true);
  check("board hidden under stale again", board.hidden, true);
  console.log("STEP decisions-to-stale");

  byId("stale-close").dispatchEvent(click);
  await flush();
  checkBoardIntact("stale close:");
  check("focus back on opening card again", (doc.activeElement as FakeElement | null)?.closest(".card")?.dataset.id, firstCardId);
  console.log("STEP stale-close-restores-board");

  byId("stale-open").dispatchEvent(click);
  await flush();
  const searchInput = byId("board-search");
  searchInput.value = "Forgotten";
  searchInput.dispatchEvent({ type: "input" });
  await flush();
  check("no search panel over stale switch", doc.getElementById("search-panel") === null, true);
  check("stale closed by search switch", byId("stale-view").hidden, true);
  check("board visible under search", board.hidden, false);
  check("board filtered by search", countOf("in_progress"), "1");
  if (!board.textContent.includes("Forgotten login work")) throw new Error("filtered board missing the stale card: " + board.textContent);
  if (board.textContent.includes("Live worker old card")) throw new Error("non-matching card still on the filtered board");
  console.log("STEP stale-to-search");

  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  check("search cleared by escape", searchInput.value, "");
  check("focus back in search box", doc.activeElement, searchInput);
  checkBoardIntact("search escape:");
  console.log("STEP search-escape-restores-board");

  searchInput.value = "Forgotten";
  searchInput.dispatchEvent({ type: "input" });
  await flush();
  check("board filtered again", countOf("in_progress"), "1");
  byId("stale-open").dispatchEvent(click);
  await flush();
  check("stale open after search switch", byId("stale-view").hidden, false);
  check("no search panel by stale switch", doc.getElementById("search-panel") === null, true);
  check("query kept under stale", searchInput.value, "Forgotten");
  check("board hidden under stale after search", board.hidden, true);
  console.log("STEP search-to-stale");

  byId("stale-close").dispatchEvent(click);
  await flush();
  check("board back still filtered", countOf("in_progress"), "1");
  check("query kept after stale close", searchInput.value, "Forgotten");
  searchInput.focus();
  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  checkBoardIntact("search-to-stale close:");
  console.log("STEP search-to-stale-close-restores-board");

  byId("stale-open").dispatchEvent(click);
  await flush();
  byId("snoozed-open").dispatchEvent(click);
  await flush();
  check("snoozed panel open over stale switch", byId("snoozed-panel").hidden, false);
  check("stale closed by snoozed switch", byId("stale-view").hidden, true);
  check("board visible under snoozed", board.hidden, false);
  if (!byId("snoozed-list").textContent.includes("Snoozed future card")) throw new Error("snoozed list missing its card: " + byId("snoozed-list").textContent);
  console.log("STEP stale-to-snoozed");

  byId("snoozed-open").dispatchEvent(click);
  await flush();
  checkBoardIntact("snoozed toggle close:");
  console.log("STEP snoozed-toggle-close-restores-board");

  byId("snoozed-open").dispatchEvent(click);
  await flush();
  check("snoozed panel reopened", byId("snoozed-panel").hidden, false);
  byId("stale-open").dispatchEvent(click);
  await flush();
  check("stale open after snoozed switch", byId("stale-view").hidden, false);
  check("snoozed closed by stale switch", byId("snoozed-panel").hidden, true);
  check("board hidden under stale after snoozed", board.hidden, true);
  console.log("STEP snoozed-to-stale");

  byId("stale-close").dispatchEvent(click);
  await flush();
  checkBoardIntact("snoozed-to-stale close:");
  console.log("STEP snoozed-to-stale-close-restores-board");

  // One click into the search box from an open peer view, then typing: the
  // click focuses the box first, opening the panel closes the peer view
  // (whose restore moves focus), and the box must still hold focus with the
  // typed text in it. The fake focus() stands in for the browser's own
  // click-to-focus, in the same order.
  function focusSearchAndType(text: string) {
    const input = byId("board-search");
    input.focus();
    input.dispatchEvent({ type: "focus" });
    input.value = text;
    input.dispatchEvent({ type: "input" });
  }

  byId("stale-open").dispatchEvent(click);
  await flush();
  focusSearchAndType("login");
  await flush();
  const searchInputAfterStale = byId("board-search");
  check("no search panel from stale click", doc.getElementById("search-panel") === null, true);
  check("stale closed by search focus", byId("stale-view").hidden, true);
  check("decisions still hidden", byId("decisions-view").hidden, true);
  check("snoozed still hidden", byId("snoozed-panel").hidden, true);
  check("board visible from search focus", board.hidden, false);
  check("typed text lands in the box", searchInputAfterStale.value, "login");
  check("focus stays in the search box", doc.activeElement, searchInputAfterStale);
  check("board filtered from stale click", countOf("in_progress"), "1");
  if (!board.textContent.includes("Forgotten login work")) throw new Error("filtered board missing the stale card: " + board.textContent);
  console.log("STEP stale-to-search-focus-kept");

  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  checkBoardIntact("stale-to-search escape close:");

  byId("decisions-open").dispatchEvent(click);
  await flush();
  focusSearchAndType("login");
  await flush();
  const searchInputAfterDecisions = byId("board-search");
  check("no search panel from decisions click", doc.getElementById("search-panel") === null, true);
  check("decisions closed by search focus", byId("decisions-view").hidden, true);
  check("stale still hidden", byId("stale-view").hidden, true);
  check("snoozed still hidden after decisions", byId("snoozed-panel").hidden, true);
  check("board visible from decisions search", board.hidden, false);
  check("typed text lands after decisions", searchInputAfterDecisions.value, "login");
  check("focus stays in box after decisions", doc.activeElement, searchInputAfterDecisions);
  console.log("STEP decisions-to-search-focus-kept");

  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  checkBoardIntact("decisions-to-search escape close:");

  // Open a card from the filtered board, close its details (focus returns
  // to the card), then ONE Escape in the search box must clear the query
  // and the preset board must read intact.
  const rowSearchInput = byId("board-search");
  rowSearchInput.focus();
  rowSearchInput.value = "Forgotten";
  rowSearchInput.dispatchEvent({ type: "input" });
  await flush();
  check("filtered card count", countOf("in_progress"), "1");
  const staleCard = board.querySelector('.card[data-id="itm_stale"]');
  if (!staleCard) throw new Error("filtered card itm_stale missing from the board");
  board.dispatchEvent({ type: "click", target: staleCard, preventDefault() {}, stopPropagation() {} });
  await flush();
  check("detail open from filtered card", detailEl.open, true);
  detailEl.open = false;
  detailEl.dispatchEvent({ type: "openchangecomplete", detail: { value: false } });
  await flush();
  check("query kept after detail close", rowSearchInput.value, "Forgotten");
  check("still filtered after detail close", countOf("in_progress"), "1");
  check("focus returned to the card", (doc.activeElement as FakeElement | null)?.closest(".card")?.dataset.id, "itm_stale");
  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  check("escape from card keeps query", rowSearchInput.value, "Forgotten");
  rowSearchInput.focus();
  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  check("query cleared by box escape", rowSearchInput.value, "");
  check("box escape focus stays in box", doc.activeElement, rowSearchInput);
  checkBoardIntact("row escape close:");
  console.log("STEP card-from-filtered-escape-in-box");

  focusSearchAndType("login");
  await flush();
  check("no search panel after escape", doc.getElementById("search-panel") === null, true);
  check("board filtered again after escape", countOf("in_progress"), "1");
  check("reopen typed text lands", rowSearchInput.value, "login");
  check("reopen focus in the box", doc.activeElement, rowSearchInput);
  console.log("STEP search-again-after-escape");

  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  checkBoardIntact("reopen escape close:");

  // The QA sequence: that Escape closed from the box itself (no focus event
  // on the return), so no suppression may survive into the next interaction.
  // Open Stale, then ONE click into the box must open Search on that click.
  byId("stale-open").dispatchEvent(click);
  await flush();
  check("stale open for qa sequence", byId("stale-view").hidden, false);
  const qaInput = byId("board-search");
  qaInput.focus();
  await flush();
  check("one click into the box shows no panel", doc.getElementById("search-panel") === null, true);
  check("stale closed by the one click", byId("stale-view").hidden, true);
  check("decisions still hidden in qa sequence", byId("decisions-view").hidden, true);
  check("snoozed still hidden in qa sequence", byId("snoozed-panel").hidden, true);
  check("board visible in qa sequence", board.hidden, false);
  check("focus in box after one click", doc.activeElement, qaInput);
  qaInput.value = "login";
  qaInput.dispatchEvent({ type: "input" });
  await flush();
  check("typing lands after one click", qaInput.value, "login");
  check("focus still in box while typing", doc.activeElement, qaInput);
  console.log("STEP input-escape-then-stale-search-click");

  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  checkBoardIntact("qa sequence escape close:");

  byId("stale-open").dispatchEvent(click);
  await flush();
  check("stale row before refresh", byId("stale-list").querySelectorAll(".stale-open").length, 1);
  console.log("STEP view-takeover-from-peers");
  check("view enabled under stale", byId("view-open").disabled, false);
  byId("view-open").dispatchEvent(click);
  await flush();
  check("view menu open from stale", byId("view-menu").hidden, false);
  check("stale closed by view", byId("stale-view").hidden, true);
  check("board back under view menu", board.hidden, false);
  check("focus first view item", doc.activeElement, byId("columns-open"));
  byId("view-open").dispatchEvent(click);
  await flush();
  check("view menu toggled shut", byId("view-menu").hidden, true);
  checkBoardIntact("view takeover from stale close:");
  byId("decisions-open").dispatchEvent(click);
  await flush();
  check("decisions open for view switch", byId("decisions-view").hidden, false);
  check("view enabled under decisions", byId("view-open").disabled, false);
  byId("view-open").dispatchEvent(click);
  await flush();
  check("view menu open from decisions", byId("view-menu").hidden, false);
  check("decisions closed by view", byId("decisions-view").hidden, true);
  checkBoardIntact("view takeover from decisions close:");
  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  await flush();
  check("view menu escape closed", byId("view-menu").hidden, true);
  check("view escape focus", doc.activeElement, byId("view-open"));
  byId("orphans-open").dispatchEvent(click);
  await flush();
  check("workers view open for view switch", byId("orphans-view").hidden, false);
  check("view enabled under workers", byId("view-open").disabled, false);
  byId("view-open").dispatchEvent(click);
  await flush();
  check("view menu open from workers", byId("view-menu").hidden, false);
  check("workers closed by view", byId("orphans-view").hidden, true);
  checkBoardIntact("view takeover from workers close:");
  byId("stale-open").dispatchEvent(click);
  await flush();
  check("stale reopened for refresh", byId("stale-view").hidden, false);
  check("view menu closed by stale open", byId("view-menu").hidden, true);
  itemsPayload = {
    ok: true,
    fetchedAt: T0,
    items: (itemsPayload.items as Array<Record<string, unknown>>).map((entry) =>
      entry.id === "itm_stale" ? { ...entry, workers: [runningWorker] } : entry,
    ),
  };
  byId("board-refresh").dispatchEvent(click);
  await flush();
  await flush();
  check("stale count after refresh", byId("stale-count").textContent, "0");
  if (byId("stale-list").textContent.includes("Forgotten login work")) throw new Error("refreshed live-worker card still in stale list: " + byId("stale-list").textContent);
  console.log("STEP refresh-recomputes-open-list");
  console.log("DONE");

} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
}
`;
describe("stale view through the real client entry", () => {
  test("stale lifecycle through the real header buttons keeps the board intact on every close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stale-wiring-"));
    try {
      const driver = join(dir, "driver.ts");
      const mainPath = join(import.meta.dir, "../src/client/main.ts");
      const indexPath = join(import.meta.dir, "../src/client/index.html");
      await writeFile(
        driver,
        driverSource.replace("__MAIN_PATH__", mainPath).replace("__INDEX_PATH__", indexPath),
      );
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
      expect(stdout).toContain("STEP boot real-markup stale=1 decisions=1 snoozed=1");
      expect(stdout).toContain("STEP stale-open genuine-only");
      expect(stdout).toContain("STEP row-opens-details");
      expect(stdout).toContain("STEP detail-return-to-list");
      expect(stdout).toContain("STEP days-persist-disable-enable");
      expect(stdout).toContain("STEP stale-to-decisions");
      expect(stdout).toContain("STEP decisions-close-restores-board");
      expect(stdout).toContain("STEP decisions-to-stale");
      expect(stdout).toContain("STEP stale-close-restores-board");
      expect(stdout).toContain("STEP stale-to-search");
      expect(stdout).toContain("STEP search-escape-restores-board");
      expect(stdout).toContain("STEP search-to-stale");
      expect(stdout).toContain("STEP search-to-stale-close-restores-board");
      expect(stdout).toContain("STEP stale-to-snoozed");
      expect(stdout).toContain("STEP snoozed-toggle-close-restores-board");
      expect(stdout).toContain("STEP snoozed-to-stale");
      expect(stdout).toContain("STEP snoozed-to-stale-close-restores-board");
      expect(stdout).toContain("STEP stale-to-search-focus-kept");
      expect(stdout).toContain("STEP decisions-to-search-focus-kept");
      expect(stdout).toContain("STEP card-from-filtered-escape-in-box");
      expect(stdout).toContain("STEP search-again-after-escape");
      expect(stdout).toContain("STEP input-escape-then-stale-search-click");
      expect(stdout).toContain("STEP filter-set-atlas planned=0 in-progress=2");
      expect(stdout).toContain("STEP view-takeover-from-peers");
      expect(stdout).toContain("STEP refresh-recomputes-open-list");
      expect(stdout).toContain("DONE");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
