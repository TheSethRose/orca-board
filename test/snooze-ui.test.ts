import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * End-to-end UI proof for snooze snapshot consistency, through the real client entry.
 * The driver below runs in a child Bun process on purpose: the board entry and the
 * detail module read their DOM elements at import time, and bun test shares one
 * module registry across test files by default, so importing the board entry in this
 * process would bind the detail module to this harness's fake dialog elements for
 * every later test file. In the child, the driver gives the real entry a small fake
 * DOM, a stubbed fetch queue, and a clock advanced by hand, then fires the real
 * handlers: a valuechange on the bot filter, a click on the real Clear button, a
 * click on the Snoozed button, Escape, and a click on the real refresh button
 * delivering the second payload. It prints one STEP line per stage; the test asserts
 * on those markers and the child exit code.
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
let fakeNow = T0;
const fetchQueue: unknown[] = [];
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
globals.customElements = {
  whenDefined: async () => {},
  define: () => {},
  get: () => undefined,
};
// The UI SDK entry files extend these at import time; the fake DOM above is what
// the board code actually renders into, so inert stand-ins are enough here.
globals.HTMLElement = class HTMLElement {};
globals.HTMLButtonElement = class HTMLButtonElement {};
globals.HTMLInputElement = class HTMLInputElement {};
globals.HTMLSelectElement = class HTMLSelectElement {};
globals.HTMLTextAreaElement = class HTMLTextAreaElement {};
globals.HTMLFormElement = class HTMLFormElement {};
globals.CSS = { escape: (value: string) => value };
globals.fetch = async (url: string) => {
  // The shared layout read rides each refresh but is not part of the queued payloads.
  if (String(url) === "/api/layout") {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        layout: {
          order: ["needs_you", "in_progress", "waiting", "planned", "done"],
          hidden: [],
          hiddenBots: [],
        },
      }),
    };
  }
  const body = fetchQueue.shift();
  if (body === undefined) throw new Error("no stubbed payload left");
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
    createdAt: 0,
    closedAt: null,
    pr: null,
    questions: [],
    wait: null,
    ...over,
  };
}

const firstPayload = {
  ok: true,
  fetchedAt: T0,
  items: [
    makeItem({
      id: "itm_snoozed",
      number: 201,
      title: "Snoozed planned work",
      snoozedUntil: T0 + 60000,
      changedAt: T0 - 3600000,
    }),
    makeItem({ id: "itm_normal", number: 202, title: "Normal planned work", changedAt: T0 - 7200000 }),
    makeItem({
      id: "itm_nova",
      number: 204,
      title: "Nova planned work",
      owner: "nova",
      changedAt: T0 - 10800000,
    }),
    makeItem({
      id: "itm_done",
      number: 203,
      title: "Done card",
      status: "done",
      changedAt: T0 - 1800000,
      closedAt: T0 - 1800000,
    }),
  ],
};
fetchQueue.push(firstPayload);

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
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

const byId = (id: string) => doc.getElementById(id) as FakeElement;
const click = { type: "click", preventDefault() {}, stopPropagation() {} };

function section(key: string): FakeElement {
  const found = byId("board").querySelector('section[data-key="' + key + '"]');
  if (!found) throw new Error("no section for " + key);
  return found;
}

const countOf = (key: string) => section(key).dataset.count ?? "";
const titlesOf = (key: string) =>
  section(key).querySelectorAll(".card-title").map((node) => node.textContent);

try {
  await import("__MAIN_PATH__");
  await flush();
  check("load planned count", countOf("planned"), "2");
  check(
    "load planned titles",
    titlesOf("planned").join(","),
    "Normal planned work,Nova planned work",
  );
  check("load done count", countOf("done"), "1");
  check("load snoozed button", byId("snoozed-open").textContent, "Snoozed 1");
  console.log("STEP load planned=2 done=1 snoozed=1");

  fakeNow = T0 + 120000;

  byId("bot-filter").dispatchEvent({
    type: "valuechange",
    detail: { value: ["atlas"] },
    preventDefault() {},
  });
  await flush();
  // Selecting Atlas must redraw: the visible Nova card leaves, proving the handler
  // ran, while the overdue Atlas snoozed card stays hidden and counted out.
  check("filter planned count", countOf("planned"), "1");
  check("filter planned titles", titlesOf("planned").join(","), "Normal planned work");
  check("filter snoozed button", byId("snoozed-open").textContent, "Snoozed 1");
  console.log("STEP filter-toggle planned=1 nova=hidden snoozed=1");

  const clear = section("done").querySelector(".column-clear");
  if (!clear) throw new Error("no Clear button in the Done section");
  clear.dispatchEvent(click);
  await flush();
  check("clear done count", countOf("done"), "0");
  check("clear planned count", countOf("planned"), "1");
  check("clear planned titles", titlesOf("planned").join(","), "Normal planned work");
  check("clear snoozed button", byId("snoozed-open").textContent, "Snoozed 1");
  console.log("STEP clear-done planned=1 done=0 snoozed=1");

  byId("snoozed-open").dispatchEvent(click);
  await flush();
  check("panel open", byId("snoozed-panel").hidden, false);
  if (!byId("snoozed-list").textContent.includes("Snoozed planned work")) {
    throw new Error("snoozed list missing the snoozed card: " + byId("snoozed-list").textContent);
  }
  if (!byId("snoozed-list").textContent.includes("Return due")) {
    throw new Error("snoozed list missing Return due: " + byId("snoozed-list").textContent);
  }
  console.log("STEP snoozed-list overdue=Return due");
  doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  check("panel closed by Escape", byId("snoozed-panel").hidden, true);
  check("planned count after close", countOf("planned"), "1");

  fetchQueue.push({ ...firstPayload, fetchedAt: fakeNow });
  byId("board-refresh").dispatchEvent(click);
  await flush();
  check("refresh planned count", countOf("planned"), "2");
  if (!titlesOf("planned").includes("Snoozed planned work")) {
    throw new Error("refreshed board missing the restored card: " + titlesOf("planned").join(","));
  }
  // The Atlas filter still applies after restore, so the Nova card stays out.
  check(
    "refresh planned titles",
    titlesOf("planned").join(","),
    "Snoozed planned work,Normal planned work",
  );
  check("refresh snoozed button", byId("snoozed-open").textContent, "Snoozed");
  console.log("STEP refresh planned=2 snoozed=0 nova=filtered-out");

  byId("snoozed-open").dispatchEvent(click);
  await flush();
  if (!byId("snoozed-list").textContent.includes("No snoozed cards")) {
    throw new Error("snoozed list not empty after refresh: " + byId("snoozed-list").textContent);
  }
  console.log("DONE");
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
}
`;

describe("snooze snapshot through the real client handlers", () => {
  test("filter, Clear Done, and refresh handlers keep an expired snooze hidden until the refresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "snooze-ui-"));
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
      expect(stdout).toContain("STEP load planned=2 done=1 snoozed=1");
      expect(stdout).toContain("STEP filter-toggle planned=1 nova=hidden snoozed=1");
      expect(stdout).toContain("STEP clear-done planned=1 done=0 snoozed=1");
      expect(stdout).toContain("STEP snoozed-list overdue=Return due");
      expect(stdout).toContain("STEP refresh planned=2 snoozed=0 nova=filtered-out");
      expect(stdout).toContain("DONE");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
