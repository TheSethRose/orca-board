import { afterAll, describe, expect, test } from "bun:test";
import {
  type HistoryEntry,
  type ItemDetail,
  pageHistory,
  parseItemDetail,
  publicItemDetail,
  readDetailFixture,
} from "../src/detail";
import { LONG_HISTORY_ITEM_ID } from "../src/fixture";
import { FakeDocument, type FakeElement, findByClass } from "./fake-dom";

// src/client/detail.ts reads its dialog elements at import time. Give it a fake
// document first, then drive the real row builder it exports.
const doc = new FakeDocument();
const dialog = doc.register("detail", doc.createElement("div"));
(dialog as unknown as { api: { open: () => void } }).api = {
  open: () => {
    dialog.open = true;
  },
};
for (const id of ["detail-title", "detail-body", "detail-close"]) {
  doc.register(id, doc.createElement("div"));
}
const globals = globalThis as { document?: unknown };
const previousDocument = globals.document;
globals.document = doc;

const { historyEventRows } = await import("../src/client/detail");

/** The real row builder's rows, seen through the fake DOM the builder ran against. */
const rowsOf = (itemId: string, entries: readonly HistoryEntry[]): FakeElement[] =>
  historyEventRows(itemId, entries) as unknown as FakeElement[];

afterAll(() => {
  globals.document = previousDocument;
});

function findAll(root: FakeElement, className: string): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeElement) => {
    if (node.classList.contains(className)) out.push(node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return out;
}

function tagsIn(root: FakeElement): string[] {
  const out: string[] = [];
  const walk = (node: FakeElement) => {
    out.push(node.tagName);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return out;
}

const prop = (el: FakeElement, name: string): string =>
  String((el as unknown as Record<string, unknown>)[name] ?? "");

// The long-history fixture, paged the way the foundation route pages it: pages of
// older events, last page holding hist-2. The loaded state after paging to the end
// is every page put back oldest first, stripped of store paths as a reply is.
const detailText = await Bun.file(new URL("../fixtures/item-detail.json", import.meta.url)).text();
const generated = readDetailFixture(detailText, LONG_HISTORY_ITEM_ID, null);

function loadedPages(detail: ItemDetail): { pages: HistoryEntry[][]; loaded: HistoryEntry[] } {
  const pages: HistoryEntry[][] = [];
  let before: string | null = null;
  for (;;) {
    const page = pageHistory(detail.history, { before, limit: 20 });
    pages.push(page.entries);
    if (!page.hasMore) break;
    before = page.nextCursor;
  }
  return { pages, loaded: [...pages].reverse().flat() };
}

const { pages, loaded } = loadedPages(generated);
const loadedDetail = publicItemDetail({ ...generated, history: loaded });
const lastPageDetail = publicItemDetail({
  ...generated,
  history: pages.at(-1) ?? [],
});

function byAttachmentName(rows: FakeElement[], name: string): FakeElement | undefined {
  return rows.find((row) =>
    findAll(row, "attachment-image-name").some((el) => el.textContent === name),
  );
}

describe("attachments beside their comment in a loaded history", () => {
  test("hist-2 shows its image and file name beside its comment once its page is loaded", () => {
    const rows = rowsOf(loadedDetail.id, loadedDetail.history);
    const row = byAttachmentName(rows, "early-screenshot.png");
    expect(row).toBeDefined();
    if (!row) return;

    // The image: thumbnail from the read endpoint, its name as visible text beside it.
    const img = findByClass(row, "attachment-thumb-img");
    expect(img).not.toBeNull();
    expect(prop(img as FakeElement, "src")).toBe(
      `/api/items/${LONG_HISTORY_ITEM_ID}/attachments/hist-2__0`,
    );
    expect(prop(img as FakeElement, "alt")).toBe("early-screenshot.png");
    expect(findByClass(row, "attachment-image-name")?.textContent).toBe("early-screenshot.png");

    // The linked file reference: a download row carrying its name.
    const fileRow = findByClass(row, "attachment-file");
    expect(fileRow).not.toBeNull();
    expect(prop(fileRow as FakeElement, "href")).toBe(
      `/api/items/${LONG_HISTORY_ITEM_ID}/attachments/hist-2__1`,
    );
    expect((fileRow as FakeElement).getAttribute("download")).toBe("early-notes.txt");
    expect(findByClass(row, "attachment-file-name")?.textContent).toBe("early-notes.txt");

    // Beside its own comment text, with no store path anywhere in the row.
    expect(prop(findByClass(row, "event-text") as FakeElement, "innerHTML")).toContain(
      "Notes from the first pass.",
    );
    expect(prop(findByClass(row, "event-text") as FakeElement, "innerHTML")).not.toContain(
      "agent-session-attachments",
    );
    expect(prop(findByClass(row, "event-text") as FakeElement, "innerHTML")).not.toContain(
      "/Users/fixture",
    );
    expect(row.textContent).not.toContain("agent-session-attachments");
    expect(JSON.stringify(loadedDetail)).not.toContain("agent-session-attachments");

    // The toggle stays directly after the comment text it measures, attachments last.
    const classes = row.children.map((child) => child.className);
    const textAt = classes.findIndex((name) => name.includes("event-text"));
    const toggleAt = classes.findIndex((name) => name.includes("comment-toggle"));
    const filesAt = classes.findIndex((name) => name.includes("event-attachments"));
    expect(toggleAt).toBe(textAt + 1);
    expect(filesAt).toBeGreaterThan(toggleAt);

    // No other row carries an attachment block.
    expect(rows.filter((r) => findByClass(r, "event-attachments"))).toEqual([row]);
  });

  test("the last older page on its own renders hist-2 the same way", () => {
    // A page arriving later renders through the same row path as the first load.
    expect(lastPageDetail.history.map((entry) => entry.id)).toContain("hist-2");
    const rows = rowsOf(lastPageDetail.id, lastPageDetail.history);
    const row = byAttachmentName(rows, "early-screenshot.png");
    expect(row).toBeDefined();
    expect(findByClass(row as FakeElement, "attachment-file-name")?.textContent).toBe(
      "early-notes.txt",
    );
  });

  test("a read-only payload's history renders attachments through the same row path", () => {
    // The decisions read-only opener renders through the same history section and
    // row builder as the normal detail; a payload in that shape (no questions, no
    // version) carrying these entries renders the same attachment rows, no fetch.
    const readOnlyPayload: ItemDetail = { ...lastPageDetail, questions: [], version: null };
    const rows = rowsOf(readOnlyPayload.id, readOnlyPayload.history);
    const row = byAttachmentName(rows, "early-screenshot.png");
    expect(row).toBeDefined();
    expect(findByClass(row as FakeElement, "attachment-file-name")?.textContent).toBe(
      "early-notes.txt",
    );
    expect((row as FakeElement).textContent).not.toContain("agent-session-attachments");
  });

  test("hist-2's text drops the store reference it became a download row for", () => {
    const entry = loadedDetail.history.find((candidate) => candidate.id === "hist-2");
    expect(entry?.text).toBe("Notes from the first pass.\n\n(1 image)");
    // The same cleaned text on the first-load parse, before any paging assembly.
    const firstLoad = generated.history.find((candidate) => candidate.id === "hist-2");
    expect(firstLoad?.text).toBe("Notes from the first pass.\n\n(1 image)");
  });
});

const STORE = "/Users/test/Library/Application Support/orca/agent-session-attachments";
const LOG_PATH = `${STORE}/11111111-2222-4333-8444-555555555555/run.log`;

function envelope(events: unknown[]): string {
  return JSON.stringify({
    ok: true,
    result: {
      item: { uid: "itm_x", status: "in_progress", owner: { name: "atlas" }, version: 2 },
      events,
    },
  });
}

describe("file references and names", () => {
  test("an event with only a non-image file shows its name as a download row, no thumbnail", () => {
    const item = parseItemDetail(
      envelope([
        {
          id: "e5",
          kind: "commented",
          actor: { kind: "bot", botId: "bot_atlas" },
          data: { text: `Log attached.\n\n@${LOG_PATH} and @/tmp/not-a-store.txt` },
          at: 1_700_000_000_000,
        },
      ]),
    );
    // The store reference leaves the text; the plain reference stays as written.
    expect(item.history[0]?.text).toBe("Log attached.\n\n and @/tmp/not-a-store.txt");

    const rows = rowsOf(item.id, publicItemDetail(item).history);
    const row = rows[0] as FakeElement;
    expect(findByClass(row, "attachment-thumb-img")).toBeNull();
    const fileRow = findByClass(row, "attachment-file");
    expect(fileRow).not.toBeNull();
    expect(findByClass(row, "attachment-file-name")?.textContent).toBe("run.log");
    expect(prop(fileRow as FakeElement, "href")).toBe("/api/items/itm_x/attachments/e5__0");
    expect((fileRow as FakeElement).getAttribute("download")).toBe("run.log");
  });

  test("prose mentioning a store-shaped path stays byte-identical and is no attachment", () => {
    const shot = `${STORE}/22222222-3333-4444-8555-666666666666/shot.png`;
    const prose = `Ask @sam about ${LOG_PATH} later.\n\n\nSecond paragraph keeps its gaps.  \n`;
    const item = parseItemDetail(
      envelope([
        {
          id: "e5",
          kind: "commented",
          actor: { kind: "bot", botId: "bot_atlas" },
          data: { text: prose, images: [{ path: shot, name: "shot.png", bytes: 42 }] },
          at: 1_700_000_000_000,
        },
      ]),
    );
    // The mention is prose, not a host-appended reference: the text is untouched
    // (even its blank runs) and only the structured image is an attachment. The
    // trailing "(1 image)" line is the parser's own image note, added after.
    expect(item.history[0]?.text).toBe(`${prose}\n\n(1 image)`);
    expect(item.history[0]?.attachments?.map((a) => a.id)).toEqual(["e5__0"]);
  });

  test("a store reference to an image attached from metadata leaves the text, row renders", () => {
    const shot = `${STORE}/22222222-3333-4444-8555-666666666666/shot.png`;
    const item = parseItemDetail(
      envelope([
        {
          id: "e5",
          kind: "commented",
          actor: { kind: "bot", botId: "bot_atlas" },
          data: {
            text: `Shot attached.\n\n@${shot}`,
            images: [{ path: shot, name: "shot.png", bytes: 42 }],
          },
          at: 1_700_000_000_000,
        },
      ]),
    );
    expect(item.history[0]?.text).toBe("Shot attached.\n\n(1 image)");
    expect(item.history[0]?.attachments).toEqual([
      { id: "e5__0", kind: "image", name: "shot.png", path: shot, type: "image/png", bytes: 42 },
    ]);

    const rows = rowsOf(item.id, publicItemDetail(item).history);
    const row = rows[0] as FakeElement;
    expect(prop(findByClass(row, "attachment-thumb-img") as FakeElement, "src")).toBe(
      "/api/items/itm_x/attachments/e5__0",
    );
    expect(findByClass(row, "attachment-image-name")?.textContent).toBe("shot.png");
    expect(row.textContent).not.toContain("agent-session-attachments");
  });

  test("a prose sentence mentioning a store path stays intact with no download row", () => {
    const prosePath = `${STORE}/11111111-2222-4333-8444-555555555555/probe.txt`;
    const text = `Ask @/tmp then read ${prosePath} before posting`;
    const item = parseItemDetail(
      envelope([
        {
          id: "e5",
          kind: "commented",
          actor: { kind: "bot", botId: "bot_atlas" },
          data: { text },
          at: 1_700_000_000_000,
        },
      ]),
    );
    expect(item.history[0]?.text).toBe(text);
    expect(item.history[0]?.attachments).toBeUndefined();
  });

  test("a quoted reference without spaces is one download row, not two", () => {
    const bare = "/tmp/agent-session-attachments/11111111-2222-4333-8444-555555555555/probe.txt";
    const item = parseItemDetail(
      envelope([
        {
          id: "e5",
          kind: "commented",
          actor: { kind: "bot", botId: "bot_atlas" },
          data: { text: `See @"${bare}" now` },
          at: 1_700_000_000_000,
        },
      ]),
    );
    expect(item.history[0]?.attachments).toEqual([
      { id: "e5__0", kind: "file", name: "probe.txt", path: bare, type: "text/plain", bytes: null },
    ]);
    expect(item.history[0]?.text).toBe("See  now");
  });

  test("stripping a real reference leaves surrounding prose whitespace untouched", () => {
    const text = `First line.  \n\n\nSecond paragraph stays.  \n\n@${LOG_PATH}\n\n\nThird line.  \n`;
    const item = parseItemDetail(
      envelope([
        {
          id: "e5",
          kind: "commented",
          actor: { kind: "bot", botId: "bot_atlas" },
          data: { text },
          at: 1_700_000_000_000,
        },
      ]),
    );
    expect(item.history[0]?.attachments?.map((a) => a.name)).toEqual(["run.log"]);
    expect(item.history[0]?.text).toBe(
      "First line.  \n\n\nSecond paragraph stays.  \n\nThird line.  \n",
    );
  });

  test("markup in a file name renders as literal text", () => {
    const evilFile = `<img src=x onerror=alert(1)>.txt`;
    const evilImage = `<b>bold</b>.png`;
    const entries: HistoryEntry[] = [
      {
        id: "e1",
        kind: "comment",
        author: "atlas",
        authorKind: "bot",
        at: 1_000,
        text: "files",
        attachments: [
          { id: "e1__0", kind: "file", name: evilFile, type: "text/plain", bytes: null },
          { id: "e1__1", kind: "image", name: evilImage, type: "image/png", bytes: 10 },
        ],
      },
    ];
    const [row] = rowsOf("itm_x", entries);

    const fileName = findByClass(row as FakeElement, "attachment-file-name");
    expect(fileName?.textContent).toBe(evilFile);
    expect(prop(fileName as FakeElement, "innerHTML")).toBe("");

    const imageName = findByClass(row as FakeElement, "attachment-image-name");
    expect(imageName?.textContent).toBe(evilImage);
    expect(
      prop(findByClass(row as FakeElement, "attachment-thumb-img") as FakeElement, "alt"),
    ).toBe(evilImage);

    // The names became text only: no element was built out of them.
    const tags = tagsIn(row as FakeElement);
    expect(tags).not.toContain("B");
    expect(tags.filter((tag) => tag === "IMG")).toHaveLength(1);
    expect((row as FakeElement).textContent).toContain(evilFile);
    expect((row as FakeElement).textContent).toContain(evilImage);
  });
});

describe("events without attachments", () => {
  test("render exactly as before: no attachment block, comment toggle still built", () => {
    const entries: HistoryEntry[] = [
      {
        id: "e1",
        kind: "comment",
        author: "atlas",
        authorKind: "bot",
        at: 2_000,
        text: "plain comment",
      },
      {
        id: "e2",
        kind: "created",
        author: "You",
        authorKind: "you",
        at: 1_000,
        text: "Created in In progress.",
      },
    ];
    const rows = rowsOf("itm_x", entries);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(findByClass(row, "event-attachments")).toBeNull();
      expect(findByClass(row, "attachment-file")).toBeNull();
      expect(findByClass(row, "attachment-thumb-img")).toBeNull();
    }
    const comment = rows[0] as FakeElement;
    expect(comment.className).toContain("is-comment");
    expect(findByClass(comment, "comment-toggle")).not.toBeNull();
    expect(prop(findByClass(comment, "event-text") as FakeElement, "innerHTML")).toContain(
      "plain comment",
    );
    const created = rows[1] as FakeElement;
    expect(created.className).not.toContain("is-comment");
    expect(findByClass(created, "comment-toggle")).toBeNull();
  });
});
