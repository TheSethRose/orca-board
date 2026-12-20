import { afterAll, describe, expect, test } from "bun:test";
import { parsePage, resolveDependencyChain } from "../src/board";
import type { HistoryEntry } from "../src/detail";
import { lastViewed } from "../src/unseen";
import { FakeDocument, FakeElement } from "./fake-dom";

// src/client/detail.ts reads its dialog elements at import time. Give it a functional
// fake first, then drive the real openDetail load path: the load handler stores the
// viewed marks itself, so this lifecycle fails if that hook is removed, unlike the
// unit tests that write a baseline directly.
const globals = globalThis as {
  document?: unknown;
  window?: unknown;
  fetch?: unknown;
  getComputedStyle?: unknown;
  HTMLElement?: unknown;
};
const previous = {
  document: globals.document,
  window: globals.window,
  fetch: globals.fetch,
  getComputedStyle: globals.getComputedStyle,
  HTMLElement: globals.HTMLElement,
};
// One shared fake document for every file driving the real detail module: it captures
// its elements at first import, so the file that loads first hands the same registered
// elements to the others, whichever order the runner chooses.
const shared = globalThis as { __orcaDetailDoc?: FakeDocument };
if (!shared.__orcaDetailDoc) shared.__orcaDetailDoc = new FakeDocument();
const doc = shared.__orcaDetailDoc;
const fresh = doc.getElementById("detail") === null;
const dialog = fresh
  ? doc.register("detail", doc.createElement("ui-dialog"))
  : (doc.getElementById("detail") as FakeElement);
const content = fresh
  ? doc.createElement("div")
  : ((dialog.children[0] ?? doc.createElement("div")) as FakeElement);
if (fresh) content.setAttribute("data-slot", "dialog-content");
if (fresh) dialog.append(content);
const title = fresh
  ? doc.register("detail-title", doc.createElement("div"))
  : (doc.getElementById("detail-title") as FakeElement);
const body = fresh
  ? doc.register("detail-body", doc.createElement("div"))
  : (doc.getElementById("detail-body") as FakeElement);
if (fresh) doc.register("detail-close", doc.createElement("button"));
if (fresh) {
  (dialog as unknown as { api: { open: () => void } }).api = {
    open: () => {
      dialog.open = true;
    },
  };
  content.append(title, body);
  doc.body.append(dialog);
}

globals.document = doc;
globals.window = { addEventListener: () => {} };
// Comment measuring reads computed line height and tests element identity in a
// browser; the fake DOM provides neither, so stand in with the fake class itself.
globals.getComputedStyle = () => ({ lineHeight: "20px", fontSize: "14px" });
globals.HTMLElement = FakeElement;

const botEvent = (id: string, at: number): HistoryEntry => ({
  id,
  kind: "comment",
  author: "atlas",
  authorKind: "bot",
  at,
  text: `event ${id}`,
});
const youEvent = (id: string, at: number): HistoryEntry => ({
  ...botEvent(id, at),
  author: "You",
  authorKind: "you",
});

const detailFor = (id: string, history: HistoryEntry[]) => ({
  id,
  title: `Item ${id}`,
  status: "in_progress",
  statusLabel: "In progress",
  number: 1,
  owner: "atlas",
  assignee: null,
  changedAt: history[history.length - 1]?.at ?? 0,
  doneMeans: null,
  description: null,
  dependencies: resolveDependencyChain(
    {
      id,
      owner: "atlas",
      number: 1,
      title: `Item ${id}`,
      status: "in_progress",
      description: null,
    },
    [],
    1_700_000_100_000,
  ),
  questions: [],
  wait: null,
  workers: null,
  version: 1,
  prs: [],
  links: [],
  history,
});

let servedDetail = detailFor("itm_life", []);
globals.fetch = (url: string) => {
  const path = String(url);
  if (path.includes("/api/messages")) {
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, messages: [], fetchedAt: 0 }),
    });
  }
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, item: servedDetail }),
  });
};

const { openDetail } = await import("../src/client/detail");

afterAll(() => {
  globals.document = previous.document;
  globals.window = previous.window;
  globals.fetch = previous.fetch;
  globals.getComputedStyle = previous.getComputedStyle;
  globals.HTMLElement = previous.HTMLElement;
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** One board list payload read through the real list parser, as the board serves it. */
const payloadItem = (raw: Record<string, unknown>) => {
  const item = parsePage(JSON.stringify({ ok: true, result: { items: [raw] } })).items[0];
  if (!item) throw new Error("payload did not parse");
  return item;
};
const rawListItem = (uid: string, lastEventId: string, othersLastEventId: string, at: number) => ({
  uid,
  number: 1,
  owner: { botId: "bot_atlas", name: "atlas" },
  title: `Item ${uid}`,
  status: "in_progress",
  lastActivityAt: at,
  lastEventId,
  othersLastEventId,
});
const openItemArg = (uid: string) => ({
  id: uid,
  number: 1,
  title: `Item ${uid}`,
  status: "in_progress" as const,
  owner: "atlas",
  assignee: null,
  assigneeKind: null,
  doneMeans: null,
  description: null,
  snoozedUntil: null,
  changedAt: 0,
  createdAt: 0,
  closedAt: null,
  pr: null,
  questions: [],
  wait: null,
  workers: null,
});

describe("changes-since dot lifecycle", () => {
  test("viewing stores the mark, a newer others event dots, refresh keeps it, reopening clears it", async () => {
    // Open the details: the real load handler stores the newest marks itself.
    servedDetail = detailFor("itm_life", [botEvent("e1", 1_000), youEvent("e2", 2_000)]);
    openDetail(openItemArg("itm_life"), "In progress", undefined, undefined, []);
    await flush();
    expect(lastViewed.viewed("itm_life")).toEqual({
      last: { id: "e2", at: 2_000 },
      others: { id: "e1", at: 1_000 },
    });

    // The same list payload as viewed: no dot.
    const viewedPayload = payloadItem(rawListItem("itm_life", "e2", "e1", 2_000));
    expect(lastViewed.hasUnseen(viewedPayload)).toBe(false);

    // A newer event from someone else lands: the card dots.
    const newerPayload = payloadItem(rawListItem("itm_life", "e3", "e3", 3_000));
    expect(lastViewed.hasUnseen(newerPayload)).toBe(true);

    // Refreshing the list alone never clears it: same payload, then a payload
    // whose newest event is Seth's own, both keep the dot.
    expect(lastViewed.hasUnseen(newerPayload)).toBe(true);
    const ownerHeadPayload = payloadItem(rawListItem("itm_life", "e4", "e3", 4_000));
    expect(lastViewed.hasUnseen(ownerHeadPayload)).toBe(true);

    // Seth's own newer event on a card with no dot yet sets no dot.
    servedDetail = detailFor("itm_life_b", [botEvent("f1", 1_000)]);
    openDetail(openItemArg("itm_life_b"), "In progress", undefined, undefined, []);
    await flush();
    const ownNewerPayload = payloadItem(rawListItem("itm_life_b", "f2", "f1", 5_000));
    expect(lastViewed.hasUnseen(ownNewerPayload)).toBe(false);

    // Opening the details again stores the new marks and clears the dot.
    servedDetail = detailFor("itm_life", [
      botEvent("e1", 1_000),
      youEvent("e2", 2_000),
      botEvent("e3", 3_000),
    ]);
    openDetail(openItemArg("itm_life"), "In progress", undefined, undefined, []);
    await flush();
    expect(lastViewed.viewed("itm_life")?.last).toEqual({ id: "e3", at: 3_000 });
    expect(lastViewed.hasUnseen(newerPayload)).toBe(false);
    expect(lastViewed.hasUnseen(ownerHeadPayload)).toBe(false);
  });

  test("shipped-fixture shape: an opened card stays undotted when refreshes only move times", async () => {
    // The shipped fixture list carries no event ids and its times shift on every
    // load, so each periodic refresh arrives with a newer activity time and no
    // new event. That movement alone must never dot an opened card.
    servedDetail = detailFor("itm_life_c", [botEvent("g1", 1_000), botEvent("g2", 2_000)]);
    openDetail(openItemArg("itm_life_c"), "In progress", undefined, undefined, []);
    await flush();
    expect(lastViewed.viewed("itm_life_c")?.last).toEqual({ id: "g2", at: 2_000 });

    const shipped = (at: number) =>
      payloadItem({
        uid: "itm_life_c",
        number: 1,
        owner: { botId: "bot_atlas", name: "atlas" },
        title: "Item itm_life_c",
        status: "in_progress",
        lastActivityAt: at,
      });
    expect(lastViewed.hasUnseen(shipped(5_000))).toBe(false);
    expect(lastViewed.hasUnseen(shipped(9_000))).toBe(false);
  });
});
