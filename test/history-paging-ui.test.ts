import { afterAll, describe, expect, test } from "bun:test";
import {
  initialHistoryUrl,
  mergeOlderEntries,
  mergeRefreshedEntries,
  olderHistoryUrl,
  pagingInfoOf,
  scrollTopForAnchor,
} from "../src/client/history-paging";
import type { HistoryEntry } from "../src/detail";
import { pageHistory, readDetailFixture } from "../src/detail";
import { LONG_HISTORY_EVENT_COUNT, LONG_HISTORY_ITEM_ID } from "../src/fixture";
import { FakeDocument, FakeElement, findByClass } from "./fake-dom";

// src/client/detail.ts reads its dialog elements at import time. Give it a functional
// fake first (like detail-focus.test.ts), then drive the real openDetail load path
// against a stubbed fetch that serves the same pages the server cuts for itm_hist51.
// Layout is stubbed: every history row reports a rect 50px tall in list order, shifted
// by the container scrollTop, so the scroll anchor can be asserted by scrollTop and by
// the anchored row's viewport offset before and after a page lands.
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
const doc = new FakeDocument();

const dialog = doc.register("detail", doc.createElement("ui-dialog"));
const content = doc.createElement("div");
content.setAttribute("data-slot", "dialog-content");
dialog.append(content);
doc.register("detail-title", doc.createElement("div"));
const body = doc.register("detail-body", doc.createElement("div"));
const bodyEl = body as FakeElement & { scrollTop: number };
bodyEl.scrollTop = 0;
doc.register("detail-close", doc.createElement("button"));
(dialog as unknown as { api: { open: () => void } }).api = {
  open: () => {
    dialog.open = true;
  },
};
content.append(body);
doc.body.append(dialog);

globals.document = doc;
globals.window = { addEventListener: () => {} };
globals.getComputedStyle = () => ({ lineHeight: "21px", fontSize: "15px" });
globals.HTMLElement = class {};

const ROW_H = 50;
// The Load older control sits above the rows: while it is in the section it
// pushes every row down by this much, and removing it lifts them back up.
const AFFORDANCE_H = 40;
function fakeRect(this: FakeElement) {
  const scrollTop = bodyEl.scrollTop || 0;
  if (this === body) {
    return { top: 0, bottom: 400, left: 0, right: 0, width: 0, height: 400 };
  }
  const siblings = this.parentNode
    ? this.parentNode.children.filter((child) => child.tagName === "LI")
    : [];
  const index = siblings.indexOf(this);
  let top = (index < 0 ? 0 : index * ROW_H) - scrollTop;
  if (index >= 0 && body.querySelector(".history-load-older")) top += AFFORDANCE_H;
  return { top, bottom: top + ROW_H, left: 0, right: 0, width: 0, height: ROW_H };
}
(FakeElement.prototype as unknown as Record<string, unknown>).getBoundingClientRect = fakeRect;

const detailText = await Bun.file(new URL("../fixtures/item-detail.json", import.meta.url)).text();
const fullItem = readDetailFixture(detailText, LONG_HISTORY_ITEM_ID, null);

/** One server-shaped paged reply for the generated long-history item. */
function pagedBody(before: string | null) {
  const page = pageHistory(fullItem.history, { before, limit: 20 });
  return {
    ok: true,
    item: { ...fullItem, history: page.entries },
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  };
}

function reply(body: unknown, status = 200) {
  return Promise.resolve({ ok: status < 400, status, json: async () => body });
}

type FetchHandler = (url: string) => Promise<unknown>;
let handler: FetchHandler = () => reply(pagedBody(null));

/** Routes the messages read to empty and item pages through the server paging itself. */
function pagedRouter(olderPage?: (before: string) => Promise<unknown>): FetchHandler {
  return (url) => {
    if (url.includes("/api/messages")) return reply({ ok: true, messages: [], fetchedAt: 0 });
    const before = new URL(url, "http://board.test").searchParams.get("before");
    if (before !== null && olderPage) return olderPage(before);
    return reply(pagedBody(before));
  };
}

globals.fetch = (url: string) => handler(String(url));

// The query asks Bun for a fresh module instance: detail-focus.test.ts also imports
// this module in a full-suite run, bound to its own fake dialog elements at import
// time. A second instance lets this file bind the fake registered above without
// disturbing that file's instance. The specifier goes through a variable because
// tsc cannot resolve a query-bearing literal.
const detailSpecifier = "../src/client/detail?history-paging-ui";
const { openDetail } = await import(detailSpecifier);

afterAll(() => {
  globals.document = previous.document;
  globals.window = previous.window;
  globals.fetch = previous.fetch;
  globals.getComputedStyle = previous.getComputedStyle;
  globals.HTMLElement = previous.HTMLElement;
});

/** Waits until a condition on the fake DOM holds, so a slow machine cannot flake the reads. */
const until = async (predicate: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("timed out waiting for the details to settle");
};

function openHist51() {
  bodyEl.scrollTop = 0;
  openDetail(
    {
      id: LONG_HISTORY_ITEM_ID,
      number: 951,
      title: "Item with a long history",
      status: "in_progress",
      owner: "atlas",
      assignee: null,
      assigneeKind: null,
      doneMeans: null,
      description: null,
      snoozedUntil: null,
      changedAt: fullItem.changedAt ?? 0,
      createdAt: 0,
      closedAt: null,
      pr: null,
      wait: null,
      questions: [],
    },
    "In progress",
  );
}

const rowIds = () => body.querySelectorAll(".event").map((row) => row.dataset.eventId ?? "");
const newestFirst = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, i) => `hist-${from - i}`);
const loadOlderButton = () => findByClass(body, "history-load-older-button");

function click(element: FakeElement) {
  element.dispatchEvent({ type: "click", preventDefault() {}, stopPropagation() {} });
}

/** An element property (href, src) as the builder set it, for route assertions. */
const prop = (element: FakeElement, name: string): string =>
  String((element as unknown as Record<string, unknown>)[name] ?? "");

describe("history paging helpers", () => {
  test("pagingInfoOf reads paging fields and leaves full-history replies alone", () => {
    expect(pagingInfoOf(true, "hist-32")).toEqual({ hasMore: true, nextCursor: "hist-32" });
    expect(pagingInfoOf(false, null)).toEqual({ hasMore: false, nextCursor: null });
    expect(pagingInfoOf(undefined, undefined)).toBeNull();
    expect(pagingInfoOf(true, null)).toBeNull();
    expect(pagingInfoOf(true, "")).toBeNull();
    expect(pagingInfoOf("yes", "hist-32")).toBeNull();
  });

  test("page URLs carry the cursor and the 20-event page size", () => {
    expect(initialHistoryUrl("itm_hist51")).toBe("/api/items/itm_hist51?limit=20");
    expect(olderHistoryUrl("itm_hist51", "hist-32")).toBe(
      "/api/items/itm_hist51?before=hist-32&limit=20",
    );
    expect(olderHistoryUrl("itm/x?y", "hist-1 &")).toBe(
      "/api/items/itm%2Fx%3Fy?before=hist-1%20%26&limit=20",
    );
  });

  test("mergeOlderEntries prepends the page and drops ids already loaded or repeated", () => {
    const entry = (id: string): HistoryEntry => ({
      id,
      kind: "comment",
      author: "atlas",
      authorKind: "bot",
      at: 0,
      text: id,
    });
    const { merged, added } = mergeOlderEntries(
      [entry("hist-3"), entry("hist-4"), entry("hist-5")],
      [entry("hist-1"), entry("hist-2"), entry("hist-2"), entry("hist-3")],
    );
    expect(added.map((e) => e.id)).toEqual(["hist-1", "hist-2"]);
    expect(merged.map((e) => e.id)).toEqual(["hist-1", "hist-2", "hist-3", "hist-4", "hist-5"]);
  });

  test("mergeRefreshedEntries keeps older loaded pages and takes refreshed copies", () => {
    const entry = (id: string, text = id): HistoryEntry => ({
      id,
      kind: "comment",
      author: "atlas",
      authorKind: "bot",
      at: 0,
      text,
    });
    const merged = mergeRefreshedEntries(
      [entry("hist-1"), entry("hist-2"), entry("hist-3"), entry("hist-4")],
      [entry("hist-3", "fresh"), entry("hist-4"), entry("hist-5")],
    );
    expect(merged.map((candidate) => candidate.id)).toEqual([
      "hist-1",
      "hist-2",
      "hist-3",
      "hist-4",
      "hist-5",
    ]);
    expect(merged[2]?.text).toBe("fresh");
  });

  test("scrollTopForAnchor moves the scroll position by the anchor shift", () => {
    expect(scrollTopForAnchor(210, 1000, 1000)).toBe(210);
    expect(scrollTopForAnchor(210, 1000, 1500)).toBe(710);
    expect(scrollTopForAnchor(100, 500, 400)).toBe(0);
    expect(scrollTopForAnchor(210, Number.NaN, 5)).toBe(210);
    expect(scrollTopForAnchor(Number.NaN, 1, 2)).toBe(0);
  });
});

describe("load older in the open details", () => {
  test("itm_hist51 loads page by page to all 51 events with no duplicates and no affordance left", async () => {
    handler = pagedRouter();
    openHist51();
    await until(() => rowIds().length === 20);

    expect(rowIds()).toEqual(newestFirst(51, 32));
    const button = loadOlderButton();
    expect(button?.textContent).toBe("Load older");

    click(button as FakeElement);
    await until(() => rowIds().length === 40);
    expect(rowIds()).toEqual(newestFirst(51, 12));
    expect(loadOlderButton()?.textContent).toBe("Load older");

    click(loadOlderButton() as FakeElement);
    await until(() => rowIds().length === 51);
    const ids = rowIds();
    expect(ids).toEqual(newestFirst(51, 1));
    expect(ids).toHaveLength(LONG_HISTORY_EVENT_COUNT);
    expect(new Set(ids).size).toBe(LONG_HISTORY_EVENT_COUNT);
    expect(loadOlderButton()).toBeNull();
    expect(findByClass(body, "history-load-older")).toBeNull();
    const oldestRow = body.querySelectorAll(".event").at(-1);
    expect(oldestRow?.dataset.eventId).toBe("hist-1");

    // The oldest comment arrived through the clicks above: its cleaned text,
    // both attachment names and both routes render in the joined tree.
    const hist2Row = body
      .querySelectorAll(".event")
      .find((row) => row.dataset.eventId === "hist-2") as FakeElement;
    expect(hist2Row).toBeDefined();
    const eventText = findByClass(hist2Row, "event-text") as FakeElement;
    expect(prop(eventText, "innerHTML")).toContain("Notes from the first pass.");
    expect(prop(eventText, "innerHTML")).not.toContain("agent-session-attachments");
    expect(hist2Row.textContent).not.toContain("/Users/fixture");
    expect(findByClass(hist2Row, "attachment-image-name")?.textContent).toBe(
      "early-screenshot.png",
    );
    const thumb = findByClass(hist2Row, "attachment-thumb-img") as FakeElement;
    expect(prop(thumb, "src")).toBe("/api/items/itm_hist51/attachments/hist-2__0");
    expect(prop(thumb, "alt")).toBe("early-screenshot.png");
    const fileRow = findByClass(hist2Row, "attachment-file") as FakeElement;
    expect(prop(fileRow, "href")).toBe("/api/items/itm_hist51/attachments/hist-2__1");
    expect(fileRow.getAttribute("download")).toBe("early-notes.txt");
    expect(findByClass(hist2Row, "attachment-file-name")?.textContent).toBe("early-notes.txt");
  });

  test("the scroll anchor stays on the same event after a page lands", async () => {
    handler = pagedRouter();
    openHist51();
    await until(() => rowIds().length === 20);

    bodyEl.scrollTop = 210;
    const anchorRow = body.querySelectorAll(".event")[4] as FakeElement;
    expect(anchorRow.dataset.eventId).toBe("hist-47");
    const rectTop = (element: FakeElement) =>
      (
        element as FakeElement & { getBoundingClientRect: () => { top: number } }
      ).getBoundingClientRect().top;
    const anchorTopBefore = rectTop(anchorRow);
    const button = loadOlderButton() as FakeElement;
    button.focus();

    click(button);
    await until(() => rowIds().length === 40);

    expect(rowIds()).toEqual(newestFirst(51, 12));
    expect(bodyEl.scrollTop).toBe(210);
    expect(rectTop(anchorRow)).toBe(anchorTopBefore);
    expect(doc.activeElement).toBe(button);
  });

  test("the anchor stays put on the final click, when the control above the rows goes away", async () => {
    handler = pagedRouter();
    openHist51();
    await until(() => rowIds().length === 20);

    click(loadOlderButton() as FakeElement);
    await until(() => rowIds().length === 40);

    bodyEl.scrollTop = 210;
    const rectTop = (element: FakeElement) =>
      (
        element as FakeElement & { getBoundingClientRect: () => { top: number } }
      ).getBoundingClientRect().top;
    const anchorRow = body.querySelectorAll(".event")[4] as FakeElement;
    expect(anchorRow.dataset.eventId).toBe("hist-47");
    const anchorTopBefore = rectTop(anchorRow);
    expect(loadOlderButton()).not.toBeNull();

    click(loadOlderButton() as FakeElement);
    await until(() => rowIds().length === 51);
    await until(() => loadOlderButton() === null);

    expect(rowIds()).toEqual(newestFirst(51, 1));
    // The control's height left with it: the restore accounts for the removal,
    // so the anchored row keeps the same viewport offset at a lower scroll top.
    expect(rectTop(anchorRow)).toBe(anchorTopBefore);
    expect(bodyEl.scrollTop).toBe(210 - AFFORDANCE_H);
  });

  test("an upload keeps loaded older pages, the cursor and the reading position", async () => {
    const uploadEntry: HistoryEntry = {
      id: "hist-upload",
      kind: "comment",
      author: "atlas",
      authorKind: "bot",
      at: (fullItem.history.at(-1)?.at ?? 0) + 60_000,
      text: "Uploaded note.txt",
      attachments: [
        { id: "hist-upload__0", kind: "file", name: "note.txt", type: "text/plain", bytes: 5 },
      ],
    };
    const augmented = { ...fullItem, history: [...fullItem.history, uploadEntry] };
    const augBody = (before: string | null) => {
      const page = pageHistory(augmented.history, { before, limit: 20 });
      return {
        ok: true,
        item: { ...augmented, history: page.entries },
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      };
    };
    // Pages serve the original item until the upload lands; from then on the
    // server history includes the upload event, as a real read would return.
    let uploaded = false;
    handler = (url) => {
      if (url.includes("/api/messages")) return reply({ ok: true, messages: [], fetchedAt: 0 });
      if (url.includes("/attachments")) {
        uploaded = true;
        return reply(
          {
            ok: true,
            eventId: "hist-upload",
            attachmentId: "hist-upload__0",
            filename: "note.txt",
            type: "text/plain",
            size: 5,
          },
          201,
        );
      }
      const before = new URL(url, "http://board.test").searchParams.get("before");
      return reply(uploaded ? augBody(before) : pagedBody(before));
    };
    openHist51();
    await until(() => rowIds().length === 20);

    click(loadOlderButton() as FakeElement);
    await until(() => rowIds().length === 40);

    bodyEl.scrollTop = 210;
    const rectTop = (element: FakeElement) =>
      (
        element as FakeElement & { getBoundingClientRect: () => { top: number } }
      ).getBoundingClientRect().top;
    const rowById = (id: string) =>
      body.querySelectorAll(".event").find((row) => row.dataset.eventId === id) as FakeElement;
    const anchorTopBefore = rectTop(rowById("hist-47"));

    const input = findByClass(body, "attach-input") as FakeElement & { files?: unknown };
    expect(input).not.toBeNull();
    input.files = [new File(["hello"], "note.txt", { type: "text/plain" })];
    input.dispatchEvent({ type: "change", preventDefault() {}, stopPropagation() {} });
    await until(() => rowIds().includes("hist-upload"));

    // Older pages and their cursor survive the post-upload refresh, deduped,
    // with the reading position kept and the new attachment on its event.
    expect(rowIds()).toEqual(["hist-upload", ...newestFirst(51, 12)]);
    expect(new Set(rowIds()).size).toBe(41);
    expect(loadOlderButton()?.textContent).toBe("Load older");
    expect(rectTop(rowById("hist-47"))).toBe(anchorTopBefore);
    const uploadRow = rowById("hist-upload");
    expect(findByClass(uploadRow, "attachment-file-name")?.textContent).toBe("note.txt");
    expect(prop(findByClass(uploadRow, "attachment-file") as FakeElement, "href")).toBe(
      "/api/items/itm_hist51/attachments/hist-upload__0",
    );

    // The preserved cursor still pages to the oldest event.
    click(loadOlderButton() as FakeElement);
    await until(() => rowIds().length === 52);
    expect(rowIds()).toEqual(["hist-upload", ...newestFirst(51, 1)]);
    expect(loadOlderButton()).toBeNull();
  });

  /** An upload entry and the server-shaped pages for parentId+upload history. */
  function uploadFixture() {
    const uploadEntry: HistoryEntry = {
      id: "hist-upload",
      kind: "comment",
      author: "atlas",
      authorKind: "bot",
      at: (fullItem.history.at(-1)?.at ?? 0) + 60_000,
      text: "Uploaded note.txt",
      attachments: [
        { id: "hist-upload__0", kind: "file", name: "note.txt", type: "text/plain", bytes: 5 },
      ],
    };
    const augmented = { ...fullItem, history: [...fullItem.history, uploadEntry] };
    const augBody = (before: string | null) => {
      const page = pageHistory(augmented.history, { before, limit: 20 });
      return {
        ok: true,
        item: { ...augmented, history: page.entries },
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      };
    };
    const uploadReply = () =>
      reply(
        {
          ok: true,
          eventId: "hist-upload",
          attachmentId: "hist-upload__0",
          filename: "note.txt",
          type: "text/plain",
          size: 5,
        },
        201,
      );
    return { uploadEntry, augBody, uploadReply };
  }

  const rectTopOf = (element: FakeElement) =>
    (
      element as FakeElement & { getBoundingClientRect: () => { top: number } }
    ).getBoundingClientRect().top;
  const rowByIdIn = (id: string) =>
    body.querySelectorAll(".event").find((row) => row.dataset.eventId === id) as FakeElement;
  function dispatchUpload() {
    const input = findByClass(body, "attach-input") as FakeElement & { files?: unknown };
    expect(input).not.toBeNull();
    input.files = [new File(["hello"], "note.txt", { type: "text/plain" })];
    input.dispatchEvent({ type: "change", preventDefault() {}, stopPropagation() {} });
  }

  test("an upload refresh landing after the final page keeps the affordance gone", async () => {
    const { augBody, uploadReply } = uploadFixture();
    let uploaded = false;
    let resolveRefresh: (() => void) | null = null;
    handler = (url) => {
      if (url.includes("/api/messages")) return reply({ ok: true, messages: [], fetchedAt: 0 });
      if (url.includes("/attachments")) {
        uploaded = true;
        return uploadReply();
      }
      const before = new URL(url, "http://board.test").searchParams.get("before");
      if (uploaded && before === null && resolveRefresh === null) {
        return new Promise((resolve) => {
          resolveRefresh = () => resolve(reply(augBody(null)));
        });
      }
      return reply(uploaded ? augBody(before) : pagedBody(before));
    };
    openHist51();
    await until(() => rowIds().length === 20);
    click(loadOlderButton() as FakeElement);
    await until(() => rowIds().length === 40);

    bodyEl.scrollTop = 210;
    const anchorTopBefore = rectTopOf(rowByIdIn("hist-47"));
    dispatchUpload();
    await until(() => resolveRefresh !== null);

    // The final page lands while the refresh is still in flight.
    click(loadOlderButton() as FakeElement);
    await until(() => rowIds().length === 51);
    await until(() => loadOlderButton() === null);

    (resolveRefresh as (() => void) | null)?.();
    await until(() => rowIds().includes("hist-upload"));

    expect(rowIds()).toEqual(["hist-upload", ...newestFirst(51, 1)]);
    expect(new Set(rowIds()).size).toBe(52);
    expect(loadOlderButton()).toBeNull();
    expect(findByClass(body, "history-load-older")).toBeNull();
    expect(rectTopOf(rowByIdIn("hist-47"))).toBe(anchorTopBefore);
  });

  test("an upload refresh landing while a page is in flight still merges that page once", async () => {
    const { augBody, uploadReply } = uploadFixture();
    let uploaded = false;
    let resolveOlder: (() => void) | null = null;
    handler = (url) => {
      if (url.includes("/api/messages")) return reply({ ok: true, messages: [], fetchedAt: 0 });
      if (url.includes("/attachments")) {
        uploaded = true;
        return uploadReply();
      }
      const before = new URL(url, "http://board.test").searchParams.get("before");
      if (before === "hist-32" && resolveOlder === null) {
        return new Promise((resolve) => {
          resolveOlder = () => resolve(reply(augBody("hist-32")));
        });
      }
      return reply(uploaded ? augBody(before) : pagedBody(before));
    };
    openHist51();
    await until(() => rowIds().length === 20);

    click(loadOlderButton() as FakeElement);
    await until(() => resolveOlder !== null);

    bodyEl.scrollTop = 210;
    const anchorTopBefore = rectTopOf(rowByIdIn("hist-47"));
    dispatchUpload();
    await until(() => rowIds().includes("hist-upload"));
    expect(rowIds()).toEqual(["hist-upload", ...newestFirst(51, 32)]);

    // The in-flight page lands into the rebuilt section, deduped by event id.
    (resolveOlder as (() => void) | null)?.();
    await until(() => rowIds().length === 41);
    expect(rowIds()).toEqual(["hist-upload", ...newestFirst(51, 12)]);
    expect(new Set(rowIds()).size).toBe(41);
    expect(loadOlderButton()?.textContent).toBe("Load older");
    expect(rectTopOf(rowByIdIn("hist-47"))).toBe(anchorTopBefore);

    click(loadOlderButton() as FakeElement);
    await until(() => rowIds().length === 52);
    expect(rowIds()).toEqual(["hist-upload", ...newestFirst(51, 1)]);
    expect(loadOlderButton()).toBeNull();
  });

  test("a failed page fetch keeps history and scroll, and the same affordance retries", async () => {
    let failedOnce = false;
    handler = pagedRouter((before) => {
      if (!failedOnce) {
        failedOnce = true;
        return Promise.reject(new Error("server gone"));
      }
      return reply(pagedBody(before));
    });
    openHist51();
    await until(() => rowIds().length === 20);

    bodyEl.scrollTop = 210;
    const button = loadOlderButton() as FakeElement;
    button.focus();
    click(button);
    await until(() => loadOlderButton()?.textContent === "Retry");

    expect(rowIds()).toEqual(newestFirst(51, 32));
    expect(bodyEl.scrollTop).toBe(210);
    expect(loadOlderButton()?.textContent).toBe("Retry");
    const error = findByClass(body, "history-load-error") as FakeElement;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("Could not load older history.");
    expect(doc.activeElement).toBe(loadOlderButton());

    click(loadOlderButton() as FakeElement);
    await until(() => rowIds().length === 40);
    expect(rowIds()).toEqual(newestFirst(51, 12));
    expect(loadOlderButton()?.textContent).toBe("Load older");
    expect((findByClass(body, "history-load-error") as FakeElement).hidden).toBe(true);
  });

  test("a 400 from a stale cursor clears the affordance without losing loaded history", async () => {
    handler = pagedRouter(() =>
      reply({ ok: false, error: "That history page link is not valid." }, 400),
    );
    openHist51();
    await until(() => rowIds().length === 20);

    click(loadOlderButton() as FakeElement);
    await until(() => loadOlderButton() === null);

    expect(rowIds()).toEqual(newestFirst(51, 32));
    expect(loadOlderButton()).toBeNull();
    expect(findByClass(body, "history-load-older")).toBeNull();
  });

  test("a full-history detail with no paging fields shows no affordance", async () => {
    handler = (url) =>
      url.includes("/api/messages")
        ? reply({ ok: true, messages: [], fetchedAt: 0 })
        : reply({ ok: true, item: fullItem });
    openHist51();
    await until(() => rowIds().length === 51);

    expect(rowIds()).toEqual(newestFirst(51, 1));
    expect(loadOlderButton()).toBeNull();
    expect(findByClass(body, "history-load-older")).toBeNull();
  });
});
