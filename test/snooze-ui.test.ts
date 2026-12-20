import { afterAll, describe, expect, mock, test } from "bun:test";
import type { Item, ItemsResponse } from "../src/board";

/**
 * End-to-end UI proof for snooze snapshot consistency, through the real client entry.
 * main.ts is the board script itself: it registers the bot-filter, Clear Done, picker,
 * and refresh handlers on import and loads once. This harness gives it a small fake DOM
 * (in the spirit of the messages-panel handler tests), a stubbed fetch queue, and a
 * clock the test advances by hand, then fires those real handlers: a valuechange on
 * the filter, a click on the real Clear button, a click on the Snoozed button, Escape,
 * and a click on the real refresh button delivering the second payload.
 */

type Listener = (event: never) => void;

class FakeElement {
  tagName: string;
  parentNode: FakeElement | null = null;
  children: FakeElement[] = [];
  dataset: Record<string, string> = {};
  style: Record<string, string> & { setProperty: (name: string, value: string) => void } =
    Object.assign(
      { setProperty: (_name: string, _value: string) => {} },
      {} as Record<string, string>,
    );
  hidden = false;
  open = false;
  disabled = false;
  value: unknown = "";
  title = "";
  innerHTML = "";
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
    this.classes = new Set(value.split(/\s+/).filter(Boolean));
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

  focus() {
    this.doc.activeElement = this;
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
        this.matches(childParts[1] as string) &&
        (this.parentNode?.matches(childParts[0] as string) ?? false)
      );
    }
    const parts = trimmed.split(/\s+/);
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
    const match = /^([a-zA-Z][\w-]*)?((?:\.[\w-]+|\[[^\]]+\])*)$/.exec(compound);
    if (!match) return false;
    if (match[1] && this.tagName !== match[1].toUpperCase()) return false;
    for (const part of match[2]?.match(/\.[\w-]+|\[[^\]]+\]/g) ?? []) {
      if (part.startsWith(".")) {
        if (!this.classes.has(part.slice(1))) return false;
      } else {
        const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part);
        if (!attr) return false;
        const name = attr[1] as string;
        // dataset.key is the data-key attribute, as in a browser.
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
const previous = {
  document: globals.document,
  window: globals.window,
  localStorage: globals.localStorage,
  location: globals.location,
  history: globals.history,
  customElements: globals.customElements,
  CSS: globals.CSS,
  fetch: globals.fetch,
  setTimeout: globals.setTimeout,
  clearTimeout: globals.clearTimeout,
  setInterval: globals.setInterval,
  clearInterval: globals.clearInterval,
  now: Date.now,
};

const T0 = 1_800_000_000_000;
let fakeNow = T0;
const fetchQueue: ItemsResponse[] = [];
const scheduled: { callback: () => void }[] = [];

const doc = new FakeDocument();
const hiddenPanel = (id: string) => {
  const el = doc.register(id, doc.createElement("div"));
  el.hidden = true;
  return el;
};
for (const id of [
  "columns-panel",
  "hide-bots-panel",
  "snoozed-panel",
  "messages-panel",
  "messages-backdrop",
  "messages-filter",
  "messages-state",
  "alert",
  "notice",
]) {
  hiddenPanel(id);
}
doc.register("saved-notice", doc.createElement("p")).hidden = true;
const filterEl = doc.register("bot-filter", doc.createElement("ui-toggle-group"));
const allToggle = doc.createElement("ui-toggle");
allToggle.setAttribute("value", "*");
filterEl.append(allToggle);

globals.document = doc;
globals.window = {
  innerWidth: 1280,
  innerHeight: 900,
  addEventListener: () => {},
  getSelection: () => ({ toString: () => "" }),
};
globals.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globals.location = { search: "", pathname: "/", hash: "" };
globals.history = { replaceState: () => {} };
globals.customElements = { whenDefined: async () => {}, define: () => {} };
globals.CSS = { escape: (value: string) => value };
globals.fetch = async () => {
  const body = fetchQueue.shift();
  if (!body) throw new Error("no stubbed payload left");
  return { ok: true, status: 200, json: async () => body };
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
Date.now = () => fakeNow;

const item = (over: Partial<Item>): Item => ({
  id: "itm",
  number: null,
  title: "Card",
  status: "planned",
  owner: "atlas",
  assignee: null,
  doneMeans: null,
  description: null,
  snoozedUntil: null,
  changedAt: T0 - 3_600_000,
  closedAt: null,
  pr: null,
  questions: [],
  wait: null,
  ...over,
});

const firstPayload: ItemsResponse = {
  ok: true,
  fetchedAt: T0,
  items: [
    item({
      id: "itm_snoozed",
      number: 201,
      title: "Snoozed planned work",
      snoozedUntil: T0 + 60_000,
      changedAt: T0 - 3_600_000,
    }),
    item({
      id: "itm_normal",
      number: 202,
      title: "Normal planned work",
      changedAt: T0 - 7_200_000,
    }),
    item({
      id: "itm_done",
      number: 203,
      title: "Done card",
      status: "done",
      changedAt: T0 - 1_800_000,
      closedAt: T0 - 1_800_000,
    }),
  ],
};
fetchQueue.push(firstPayload);

mock.module("@ui-sdk/web/avatar", () => ({}));
mock.module("@ui-sdk/web/collapsible", () => ({}));
mock.module("@ui-sdk/web/dialog", () => ({}));
mock.module("@ui-sdk/web/toggle", () => ({}));

// The real board entry: registers its handlers and loads the first payload.
await import("../src/client/main");

afterAll(() => {
  globals.document = previous.document;
  globals.window = previous.window;
  globals.localStorage = previous.localStorage;
  globals.location = previous.location;
  globals.history = previous.history;
  globals.customElements = previous.customElements;
  globals.CSS = previous.CSS;
  globals.fetch = previous.fetch;
  globals.setTimeout = previous.setTimeout;
  globals.clearTimeout = previous.clearTimeout;
  globals.setInterval = previous.setInterval;
  globals.clearInterval = previous.clearInterval;
  Date.now = previous.now;
});

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

const byId = (id: string) => doc.getElementById(id) as FakeElement;
const click = { type: "click", preventDefault() {}, stopPropagation() {} };

function section(key: string): FakeElement {
  const found = byId("board").querySelector(`section[data-key="${key}"]`);
  if (!found) throw new Error(`no section for ${key}`);
  return found;
}

const countOf = (key: string) => section(key).dataset.count ?? "";
const titlesOf = (key: string) =>
  section(key)
    .querySelectorAll(".card-title")
    .map((node) => node.textContent);

describe("snooze snapshot through the real client handlers", () => {
  test("filter, Clear Done, and refresh handlers keep an expired snooze hidden until the refresh", async () => {
    await flush();
    expect(countOf("planned")).toBe("1");
    expect(titlesOf("planned")).toEqual(["Normal planned work"]);
    expect(countOf("done")).toBe("1");
    expect(byId("snoozed-open").textContent).toBe("Snoozed 1");

    // The clock moves past the deadline with no new payload delivered.
    fakeNow = T0 + 120_000;

    // The real bot-filter handler redraws from the loaded payload.
    byId("bot-filter").dispatchEvent({
      type: "valuechange",
      detail: { value: ["atlas"] },
      preventDefault() {},
    });
    await flush();
    expect(countOf("planned")).toBe("1");
    expect(titlesOf("planned")).toEqual(["Normal planned work"]);
    expect(byId("snoozed-open").textContent).toBe("Snoozed 1");

    // The real Clear Done button redraws the same way.
    const clear = section("done").querySelector(".column-clear");
    if (!clear) throw new Error("no Clear button in the Done section");
    clear.dispatchEvent(click);
    await flush();
    expect(countOf("done")).toBe("0");
    expect(countOf("planned")).toBe("1");
    expect(titlesOf("planned")).toEqual(["Normal planned work"]);
    expect(byId("snoozed-open").textContent).toBe("Snoozed 1");

    // The Snoozed list opened in this window still shows the snapshot row, overdue.
    byId("snoozed-open").dispatchEvent(click);
    await flush();
    expect(byId("snoozed-panel").hidden).toBe(false);
    expect(byId("snoozed-list").textContent).toContain("Snoozed planned work");
    expect(byId("snoozed-list").textContent).toContain("Return due");
    doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
    expect(byId("snoozed-panel").hidden).toBe(true);
    expect(countOf("planned")).toBe("1");

    // The real refresh button delivers the second payload, fetchedAt past the
    // deadline with the same return time now expired in the payload.
    fetchQueue.push({ ...firstPayload, fetchedAt: fakeNow });
    byId("board-refresh").dispatchEvent(click);
    await flush();
    expect(countOf("planned")).toBe("2");
    expect(titlesOf("planned")).toContain("Snoozed planned work");
    expect(byId("snoozed-open").textContent).toBe("Snoozed");

    byId("snoozed-open").dispatchEvent(click);
    await flush();
    expect(byId("snoozed-list").textContent).toContain("No snoozed cards");
  });
});
