import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * End-to-end proof that hiding the tab pauses the periodic refresh, through the
 * real client entry. The driver runs in a child Bun process on purpose, as in
 * snooze-ui.test.ts: the entry reads its DOM at import time, so this process
 * gives it a small fake DOM, a stubbed fetch that only counts item and message
 * reads, and a hand-run timer queue. It then drives the real visibilitychange
 * handler, the real poll timer, and the real refresh button, and prints one
 * STEP line per stage for the test to assert on.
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
  visibilityState: string = "visible";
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
const POLL_MS = 12000;
let fakeNow = T0;
let itemsFetches = 0;
let messagesFetches = 0;
let otherFetches = 0;

type TimerRecord = { id: number; callback: () => void; due: number; interval: number | null };
const timers = new Map<number, TimerRecord>();
let nextTimerId = 1;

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
globals.HTMLElement = class HTMLElement {};
globals.HTMLButtonElement = class HTMLButtonElement {};
globals.HTMLInputElement = class HTMLInputElement {};
globals.HTMLSelectElement = class HTMLSelectElement {};
globals.HTMLTextAreaElement = class HTMLTextAreaElement {};
globals.HTMLFormElement = class HTMLFormElement {};
globals.CSS = { escape: (value: string) => value };
globals.fetch = async (url: unknown) => {
  const path = String(url);
  if (path === "/api/items") {
    itemsFetches++;
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, fetchedAt: fakeNow, items: [makeItem()] }),
    };
  }
  if (path === "/api/messages") {
    messagesFetches++;
    return { ok: true, status: 200, json: async () => ({ ok: true, messages: [] }) };
  }
  if (path === "/api/layout") {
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
  otherFetches++;
  throw new Error("unexpected fetch: " + path);
};
globals.setTimeout = (callback: () => void, delay?: number) => {
  const id = nextTimerId++;
  timers.set(id, { id, callback, due: fakeNow + (delay ?? 0), interval: null });
  return id;
};
globals.clearTimeout = (id: unknown) => {
  timers.delete(id as number);
};
globals.setInterval = (callback: () => void, delay?: number) => {
  const id = nextTimerId++;
  const every = delay ?? 0;
  timers.set(id, { id, callback, due: fakeNow + every, interval: every });
  return id;
};
globals.clearInterval = (id: unknown) => {
  timers.delete(id as number);
};
Date.now = () => fakeNow;

function makeItem() {
  return {
    id: "itm_visible",
    number: 101,
    title: "Visible card",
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
  };
}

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
  for (let i = 0; i < 200; i++) await Promise.resolve();
}

function pendingTimeouts(): number {
  let count = 0;
  for (const timer of timers.values()) {
    if (timer.interval === null) count++;
  }
  return count;
}

async function advance(ms: number) {
  const target = fakeNow + ms;
  for (;;) {
    let next: TimerRecord | null = null;
    for (const timer of timers.values()) {
      if (timer.due > target) continue;
      if (next === null || timer.due < next.due || (timer.due === next.due && timer.id < next.id)) {
        next = timer;
      }
    }
    if (next === null) break;
    fakeNow = next.due;
    if (next.interval === null) timers.delete(next.id);
    else next.due = fakeNow + next.interval;
    next.callback();
    await flush();
  }
  fakeNow = target;
  await flush();
}

const byId = (id: string) => doc.getElementById(id) as FakeElement;
const click = { type: "click", preventDefault() {}, stopPropagation() {} };

function setVisibility(state: string) {
  doc.visibilityState = state;
  doc.dispatchEvent({ type: "visibilitychange" });
}

try {
  await import("__MAIN_PATH__");
  await flush();
  check("initial items", itemsFetches, 1);
  check("initial messages", messagesFetches, 1);
  check("initial poll timer", pendingTimeouts(), 1);
  console.log("STEP initial items=1 messages=1 timers=1");

  setVisibility("hidden");
  check("hidden poll timer cancelled", pendingTimeouts(), 0);
  await advance(POLL_MS * 3);
  check("hidden items", itemsFetches, 1);
  check("hidden messages", messagesFetches, 1);
  check("hidden poll timer", pendingTimeouts(), 0);
  console.log("STEP hidden items=1 messages=1 timers=0");

  setVisibility("visible");
  check("visible prompt items", itemsFetches, 2);
  await flush();
  check("visible messages", messagesFetches, 2);
  check("visible poll timer", pendingTimeouts(), 1);
  await advance(POLL_MS - 1);
  check("before interval items", itemsFetches, 2);
  await advance(1);
  check("resumed items", itemsFetches, 3);
  check("resumed messages", messagesFetches, 3);
  console.log("STEP visible-prompt-and-resume items=3 messages=3");

  setVisibility("hidden");
  byId("board-refresh").dispatchEvent(click);
  await flush();
  check("manual hidden items", itemsFetches, 3);
  check("manual hidden messages", messagesFetches, 3);
  await advance(POLL_MS * 2);
  check("manual hidden after wait items", itemsFetches, 3);
  setVisibility("visible");
  check("manual queued prompt items", itemsFetches, 4);
  await flush();
  check("manual queued messages", messagesFetches, 4);
  await advance(POLL_MS);
  check("manual queued resume items", itemsFetches, 5);
  console.log("STEP manual-hidden-queued items=5 messages=5");

  for (let cycle = 0; cycle < 3; cycle++) {
    setVisibility("hidden");
    setVisibility("visible");
    await flush();
  }
  check("toggle cycles items", itemsFetches, 8);
  check("toggle cycles messages", messagesFetches, 8);
  check("toggle cycles poll timer", pendingTimeouts(), 1);
  await advance(POLL_MS - 1);
  check("toggle cycles no extra items", itemsFetches, 8);
  console.log("STEP toggles-completed items=8 messages=8");

  setVisibility("hidden");
  setVisibility("visible");
  setVisibility("hidden");
  setVisibility("visible");
  setVisibility("hidden");
  setVisibility("visible");
  check("rapid in-flight started items", itemsFetches, 9);
  await flush();
  check("rapid in-flight settled items", itemsFetches, 10);
  check("rapid in-flight messages", messagesFetches, 10);
  check("rapid in-flight poll timer", pendingTimeouts(), 1);
  await advance(POLL_MS);
  check("rapid in-flight resume items", itemsFetches, 11);
  console.log("STEP toggles-in-flight items=11 messages=11");

  setVisibility("hidden");
  setVisibility("visible");
  setVisibility("hidden");
  await flush();
  check("in-flight hidden items", itemsFetches, 12);
  check("in-flight hidden messages", messagesFetches, 11);
  check("in-flight hidden poll timer", pendingTimeouts(), 0);
  await advance(POLL_MS * 2);
  check("in-flight hidden wait items", itemsFetches, 12);
  check("in-flight hidden wait messages", messagesFetches, 11);
  setVisibility("visible");
  check("in-flight return prompt items", itemsFetches, 13);
  await flush();
  check("in-flight return messages", messagesFetches, 12);
  await advance(POLL_MS);
  check("in-flight resume items", itemsFetches, 14);
  check("in-flight resume messages", messagesFetches, 13);
  check("other fetches", otherFetches, 0);
  console.log("STEP in-flight-while-hidden items=14 messages=13");
  console.log("DONE");
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
}
`;

describe("pause refresh while the tab is hidden", () => {
  test("hidden fires no periodic reads, return fires one promptly, and the interval resumes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "visibility-refresh-"));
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
      expect(stdout).toContain("STEP initial items=1 messages=1 timers=1");
      expect(stdout).toContain("STEP hidden items=1 messages=1 timers=0");
      expect(stdout).toContain("STEP visible-prompt-and-resume items=3 messages=3");
      expect(stdout).toContain("STEP manual-hidden-queued items=5 messages=5");
      expect(stdout).toContain("STEP toggles-completed items=8 messages=8");
      expect(stdout).toContain("STEP toggles-in-flight items=11 messages=11");
      expect(stdout).toContain("STEP in-flight-while-hidden items=14 messages=13");
      expect(stdout).toContain("DONE");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
