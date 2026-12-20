import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { request } from "node:http";
import {
  HISTORY_PAGE_MAX_SIZE,
  HistoryPageError,
  pageHistory,
  parseHistoryPageQuery,
  readDetailFixture,
} from "../src/detail";
import { LONG_HISTORY_EVENT_COUNT, LONG_HISTORY_ITEM_ID } from "../src/fixture";

const detailText = await Bun.file(new URL("../fixtures/item-detail.json", import.meta.url)).text();

const generated = readDetailFixture(detailText, LONG_HISTORY_ITEM_ID, null);
const expectedIds = Array.from({ length: LONG_HISTORY_EVENT_COUNT }, (_, i) => `hist-${i + 1}`);

describe("the generated long-history fixture", () => {
  test("builds 51 events with stable ids, oldest first, one minute apart", () => {
    expect(generated.id).toBe(LONG_HISTORY_ITEM_ID);
    expect(generated.history.map((entry) => entry.id)).toEqual(expectedIds);
    expect(generated.history[0]?.kind).toBe("created");
    const gaps = generated.history
      .slice(1)
      .map((entry, i) => entry.at - (generated.history[i]?.at ?? 0));
    expect(new Set(gaps)).toEqual(new Set([60_000]));
    expect(generated.history.at(-1)?.at).toBe(generated.changedAt ?? -1);
  });

  test("the oldest comment carries an image and a file reference, and no other event does", () => {
    const firstComment = generated.history[1];
    expect(firstComment?.kind).toBe("comment");
    expect(firstComment?.attachments?.map((a) => [a.id, a.kind, a.name])).toEqual([
      ["hist-2__0", "image", "early-screenshot.png"],
      ["hist-2__1", "file", "early-notes.txt"],
    ]);
    const withFiles = generated.history.filter((entry) => entry.attachments?.length);
    expect(withFiles.map((entry) => entry.id)).toEqual(["hist-2"]);
  });

  test("every time shifts together when the card time moves, order intact", () => {
    const target = (generated.changedAt ?? 0) + 123_456;
    const shifted = readDetailFixture(detailText, LONG_HISTORY_ITEM_ID, target);
    expect(shifted.changedAt).toBe(target);
    expect(shifted.history.map((entry) => entry.id)).toEqual(expectedIds);
    expect(shifted.history.map((entry) => entry.at)).toEqual(
      generated.history.map((entry) => entry.at + 123_456),
    );
  });
});

describe("parseHistoryPageQuery", () => {
  test("no parameters means no paging and the default size", () => {
    expect(parseHistoryPageQuery(new URLSearchParams())).toEqual({
      before: null,
      limit: 20,
      paging: false,
    });
  });

  test("an oversized limit clamps to the maximum instead of failing", () => {
    expect(parseHistoryPageQuery(new URLSearchParams("limit=9999"))).toEqual({
      before: null,
      limit: HISTORY_PAGE_MAX_SIZE,
      paging: true,
    });
  });

  test.each([
    "limit=abc",
    "limit=0",
    "limit=-1",
    "limit=1.5",
    "limit=",
    "before=",
    "before=%20%20",
  ])("refuses %s", (query) => {
    expect(() => parseHistoryPageQuery(new URLSearchParams(query))).toThrow(HistoryPageError);
  });
});

describe("pageHistory", () => {
  test("paging page by page yields all 51 in order with no duplicates and no gaps", () => {
    const pages: string[][] = [];
    let before: string | null = null;
    for (;;) {
      const page = pageHistory(generated.history, { before, limit: 20 });
      pages.push(page.entries.map((entry) => entry.id));
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      before = page.nextCursor;
      expect(before).not.toBeNull();
    }
    expect(pages.map((page) => page.length)).toEqual([20, 20, 11]);
    const rebuilt = [...pages].reverse().flat();
    expect(rebuilt).toEqual(expectedIds);
    expect(new Set(rebuilt).size).toBe(51);
  });

  test("the cursor is exclusive, so no event repeats across a boundary", () => {
    const first = pageHistory(generated.history, { before: null, limit: 5 });
    expect(first.entries.map((entry) => entry.id)).toEqual([
      "hist-47",
      "hist-48",
      "hist-49",
      "hist-50",
      "hist-51",
    ]);
    expect(first.nextCursor).toBe("hist-47");
    const second = pageHistory(generated.history, { before: first.nextCursor, limit: 5 });
    expect(second.entries.at(-1)?.id).toBe("hist-46");
    expect(second.entries.some((entry) => entry.id === "hist-47")).toBe(false);
  });

  test("a cursor at the oldest event returns an empty page with hasMore false", () => {
    expect(pageHistory(generated.history, { before: "hist-1", limit: 20 })).toEqual({
      entries: [],
      hasMore: false,
      nextCursor: null,
    });
  });

  test("a cursor naming no event is refused", () => {
    expect(() => pageHistory(generated.history, { before: "hist-99", limit: 20 })).toThrow(
      HistoryPageError,
    );
  });

  test("a page size under one is refused instead of stalling the loop", () => {
    expect(() => pageHistory(generated.history, { before: null, limit: 0 })).toThrow(
      HistoryPageError,
    );
  });

  test("the file-carrying event sits only in the last page", () => {
    let before: string | null = null;
    const pages: string[][] = [];
    for (;;) {
      const page = pageHistory(generated.history, { before, limit: 20 });
      pages.push(page.entries.map((entry) => entry.id));
      if (!page.hasMore) break;
      before = page.nextCursor;
    }
    expect(pages.slice(0, -1).flat()).not.toContain("hist-2");
    expect(pages.at(-1)).toContain("hist-2");
  });
});

const PORT = 48_000 + Math.floor(Math.random() * 9_000);
let server: ReturnType<typeof Bun.spawn>;

/** GET with an exact Host header (fetch would rewrite it). */
function get(path: string, host = `127.0.0.1:${PORT}`): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: PORT, path, headers: { host } }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

beforeAll(async () => {
  server = Bun.spawn(["bun", "src/server.ts"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ORCA_BOARD_FIXTURE: "fixtures/items.json",
      // A CLI that cannot run proves fixture mode never calls it.
      ORCA_CLI: "/nonexistent/orca",
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("orca-board on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
});

afterAll(() => {
  server.kill();
});

describe("GET /api/items/:uid with history paging", () => {
  test("paging the 51-event item to the end yields all 51, in order, with the file on the last page only", async () => {
    const pages: { ids: string[]; hasMore: boolean; nextCursor: string | null; body: never }[] = [];
    let query = "limit=20";
    for (;;) {
      const { status, body } = await get(`/api/items/${LONG_HISTORY_ITEM_ID}?${query}`);
      expect(status).toBe(200);
      const json = JSON.parse(body);
      expect(json.ok).toBe(true);
      pages.push({
        ids: json.item.history.map((entry: { id: string }) => entry.id),
        hasMore: json.hasMore,
        nextCursor: json.nextCursor,
        body: json as never,
      });
      if (!json.hasMore) break;
      query = `before=${encodeURIComponent(json.nextCursor)}&limit=20`;
    }
    expect(pages.map((page) => page.ids.length)).toEqual([20, 20, 11]);
    expect(pages.map((page) => page.hasMore)).toEqual([true, true, false]);
    expect(pages.map((page) => page.nextCursor)).toEqual(["hist-32", "hist-12", null]);
    const rebuilt = [...pages].reverse().flatMap((page) => page.ids);
    expect(rebuilt).toEqual(expectedIds);
    expect(new Set(rebuilt).size).toBe(51);

    expect(pages.slice(0, -1).flatMap((page) => page.ids)).not.toContain("hist-2");
    const lastBody = pages.at(-1)?.body as unknown as {
      item: { history: { id: string; attachments?: Record<string, unknown>[] }[] };
    };
    const fileEvent = lastBody.item.history.find((entry) => entry.id === "hist-2");
    expect(fileEvent?.attachments?.map((a) => a.name)).toEqual([
      "early-screenshot.png",
      "early-notes.txt",
    ]);
    // Store paths never reach the client, on any page.
    for (const page of pages) {
      const body = page.body as unknown as {
        item: { history: { attachments?: Record<string, unknown>[] }[] };
      };
      for (const entry of body.item.history) {
        for (const attachment of entry.attachments ?? []) {
          expect(Object.hasOwn(attachment, "path")).toBe(false);
        }
      }
    }
  });

  test("the first load with no parameters is unchanged for an existing item", async () => {
    const { status, body } = await get("/api/items/itm_101");
    expect(status).toBe(200);
    const json = JSON.parse(body);
    expect(Object.keys(json).sort()).toEqual(["item", "ok"]);
    expect(json.item.history.map((entry: { id: string }) => entry.id)).toEqual([
      "e1",
      "e2",
      "e3",
      "e4",
      "e5",
      "e7",
      "e6",
    ]);
  });

  test("the long-history item with no parameters still returns all 51 and no paging fields", async () => {
    const { status, body } = await get(`/api/items/${LONG_HISTORY_ITEM_ID}`);
    expect(status).toBe(200);
    const json = JSON.parse(body);
    expect(Object.keys(json).sort()).toEqual(["item", "ok"]);
    expect(json.item.history.map((entry: { id: string }) => entry.id)).toEqual(expectedIds);
  });

  test("paging an existing item cuts pages in the board order", async () => {
    const first = JSON.parse((await get("/api/items/itm_101?limit=3")).body);
    expect(first.item.history.map((entry: { id: string }) => entry.id)).toEqual(["e5", "e7", "e6"]);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBe("e5");
    const second = JSON.parse(
      (await get(`/api/items/itm_101?before=${first.nextCursor}&limit=3`)).body,
    );
    expect(second.item.history.map((entry: { id: string }) => entry.id)).toEqual([
      "e2",
      "e3",
      "e4",
    ]);
    expect(second.hasMore).toBe(true);
    expect(second.nextCursor).toBe("e2");
    const third = JSON.parse(
      (await get(`/api/items/itm_101?before=${second.nextCursor}&limit=3`)).body,
    );
    expect(third.item.history.map((entry: { id: string }) => entry.id)).toEqual(["e1"]);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();
  });

  test("a cursor at the oldest event returns an empty page with hasMore false", async () => {
    const { status, body } = await get(`/api/items/${LONG_HISTORY_ITEM_ID}?before=hist-1`);
    expect(status).toBe(200);
    const json = JSON.parse(body);
    expect(json.ok).toBe(true);
    expect(json.item.history).toEqual([]);
    expect(json.hasMore).toBe(false);
    expect(json.nextCursor).toBeNull();
  });

  test("a before with no limit uses the default page size", async () => {
    const { status, body } = await get(`/api/items/${LONG_HISTORY_ITEM_ID}?before=hist-51`);
    expect(status).toBe(200);
    const json = JSON.parse(body);
    expect(json.item.history.map((entry: { id: string }) => entry.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `hist-${31 + i}`),
    );
    expect(json.hasMore).toBe(true);
    expect(json.nextCursor).toBe("hist-31");
  });

  test.each([
    "limit=abc",
    "limit=0",
    "limit=-1",
    "limit=1.5",
    "limit=",
    "before=",
    "before=no-such-event",
    "before=%20",
  ])("a malformed paging query %s is refused with 400, never a 500", async (query) => {
    const { status, body } = await get(`/api/items/${LONG_HISTORY_ITEM_ID}?${query}`);
    expect(status).toBe(400);
    const json = JSON.parse(body);
    expect(json.ok).toBe(false);
    expect(typeof json.error).toBe("string");
  });

  test("an oversized limit clamps to the maximum page", async () => {
    const { status, body } = await get(`/api/items/${LONG_HISTORY_ITEM_ID}?limit=9999`);
    expect(status).toBe(200);
    const json = JSON.parse(body);
    expect(json.item.history).toHaveLength(50);
    expect(json.item.history[0].id).toBe("hist-2");
    expect(json.item.history.at(-1).id).toBe("hist-51");
    expect(json.hasMore).toBe(true);
    expect(json.nextCursor).toBe("hist-2");
  });

  test("paged replies still reject a non-loopback host", async () => {
    const { status } = await get(
      `/api/items/${LONG_HISTORY_ITEM_ID}?limit=20`,
      `evil.example:${PORT}`,
    );
    expect(status).toBe(403);
  });

  test("the long-history card and its detail line up in time through the fixture", async () => {
    const list = JSON.parse((await get("/api/items")).body);
    const card = list.items.find((i: { id: string }) => i.id === LONG_HISTORY_ITEM_ID);
    expect(card).toBeDefined();
    const { item } = JSON.parse((await get(`/api/items/${LONG_HISTORY_ITEM_ID}`)).body);
    expect(item.changedAt).toBe(card.changedAt);
    expect(item.history.at(-1).at).toBe(card.changedAt);
    expect(item.history[0].id).toBe("hist-1");
  });
});
