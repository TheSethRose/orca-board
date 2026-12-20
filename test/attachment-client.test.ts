import { describe, expect, test } from "bun:test";
import { contentDisposition } from "../src/attachment";
import {
  attachFilesInOrder,
  attachmentUrl,
  attachmentView,
  dispatchTargetUid,
  filesOf,
  formatBytes,
  pasteAttaches,
  runAttachBatch,
  uploadOne,
} from "../src/client/attachment";
import type { DetailAttachment } from "../src/detail";
import { historyRows } from "../src/detail-view";

describe("pasteAttaches", () => {
  const open = { modalOpen: true, inField: false, fileCount: 1 };

  test("attaches only with the modal open, outside any field, with files present", () => {
    expect(pasteAttaches(open)).toBe(true);
    expect(pasteAttaches({ ...open, modalOpen: false })).toBe(false);
    expect(pasteAttaches({ ...open, inField: true })).toBe(false);
    expect(pasteAttaches({ ...open, fileCount: 0 })).toBe(false);
    expect(pasteAttaches({ ...open, fileCount: 3 })).toBe(true);
  });
});

describe("dispatchTargetUid", () => {
  test("binds only while the controls' item is still the open one", () => {
    expect(dispatchTargetUid("itm_a", "itm_a")).toBe("itm_a");
    expect(dispatchTargetUid("itm_b", "itm_a")).toBeNull();
    expect(dispatchTargetUid(null, "itm_a")).toBeNull();
    expect(dispatchTargetUid("itm_a", null)).toBeNull();
    expect(dispatchTargetUid(null, null)).toBeNull();
  });
});

describe("runAttachBatch", () => {
  const file = (name: string) =>
    new File([name], name, { type: "text/plain" }) as unknown as globalThis.File;
  const okFetch = (async () =>
    ({
      ok: true,
      status: 201,
      json: async () => ({
        ok: true,
        eventId: "e9",
        attachmentId: "e9__0",
        filename: "a.txt",
        type: "text/plain",
        size: 5,
      }),
    }) as Response) as unknown as typeof fetch;

  test("reports a saved batch while its item is still current", async () => {
    let saved = 0;
    const outcome = await runAttachBatch({
      fetchFn: okFetch,
      itemId: "itm_a",
      files: [file("a.txt")],
      isCurrent: () => true,
      onSaved: () => saved++,
      onFailures: () => {},
    });
    expect(outcome).toBe("done");
    expect(saved).toBe(1);
  });

  test("a completion after a switch is stale: nothing renders, nothing refreshes", async () => {
    let current = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seenUrls: string[] = [];
    const slowFetch = (async (url: string) => {
      seenUrls.push(String(url));
      await gate;
      return {
        ok: true,
        status: 201,
        json: async () => ({
          ok: true,
          eventId: "e9",
          attachmentId: "e9__0",
          filename: "a.txt",
          type: "text/plain",
          size: 5,
        }),
      } as Response;
    }) as typeof fetch;
    let saved = 0;
    let failures = 0;
    const batch = runAttachBatch({
      fetchFn: slowFetch,
      itemId: "itm_old",
      files: [file("a.txt")],
      isCurrent: () => current,
      onSaved: () => saved++,
      onFailures: () => failures++,
    });
    // The detail switches to another card while the upload is in flight.
    current = false;
    release();
    await expect(batch).resolves.toBe("stale");
    expect(saved).toBe(0);
    expect(failures).toBe(0);
    // The only request ever made was the old item's own upload.
    expect(seenUrls).toEqual(["/api/items/itm_old/attachments"]);
  });
});

describe("contentDisposition", () => {
  test("unicode names carry an ASCII fallback plus the UTF-8 form", () => {
    const value = contentDisposition("café-日本.png", false);
    expect(value).toContain('filename="caf_-__.png"');
    expect(value).toContain("filename*=UTF-8''caf%C3%A9-%E6%97%A5%E6%9C%AC.png");
    expect(value.startsWith("attachment;")).toBe(true);
  });

  test("plain names and the inline verb read plainly", () => {
    expect(contentDisposition("shot.png", true)).toBe(
      "inline; filename=\"shot.png\"; filename*=UTF-8''shot.png",
    );
  });
});

describe("filesOf", () => {
  const file = (name: string) =>
    new File([name], name, { type: "text/plain" }) as unknown as globalThis.File;

  test("prefers the file list", () => {
    const one = file("a.txt");
    const data = { files: [one], items: [] };
    expect(filesOf(data)).toEqual([one]);
  });

  test("falls back to file items when there is no file list", () => {
    const one = file("shot.png");
    const data = {
      files: [],
      items: [
        { kind: "string", getAsFile: () => null },
        { kind: "file", getAsFile: () => one },
        { kind: "file", getAsFile: () => null },
      ],
    };
    expect(filesOf(data)).toEqual([one]);
  });

  test("reads nothing from an empty or missing payload", () => {
    expect(filesOf(null)).toEqual([]);
    expect(filesOf(undefined)).toEqual([]);
    expect(filesOf({})).toEqual([]);
    expect(filesOf({ files: [], items: [] })).toEqual([]);
  });
});

describe("attachment display mapping", () => {
  const image: DetailAttachment = {
    id: "e5__0",
    kind: "image",
    name: "shot.png",
    type: "image/png",
    bytes: 2048,
  };
  const log: DetailAttachment = {
    id: "e5__1",
    kind: "file",
    name: "run.log",
    type: "text/plain",
    bytes: null,
  };

  test("maps an attachment to its read-endpoint view with size words", () => {
    expect(attachmentView("itm_x", image)).toEqual({
      id: "e5__0",
      kind: "image",
      name: "shot.png",
      href: "/api/items/itm_x/attachments/e5__0",
      type: "image/png",
      bytes: 2048,
      sizeLabel: "2 KB",
    });
    expect(attachmentView("itm_x", log).sizeLabel).toBeNull();
    expect(attachmentUrl("a b", "e1__0")).toBe("/api/items/a%20b/attachments/e1__0");
  });

  test.each([
    [0, "0 B"],
    [512, "512 B"],
    [1023, "1023 B"],
    [1024, "1 KB"],
    [1536, "1.5 KB"],
    [2 * 1024 * 1024, "2 MB"],
  ])("formatBytes(%i) reads as %s", (bytes, want) => {
    expect(formatBytes(bytes)).toBe(want);
  });

  test("history rows carry a comment's attachments and default to none", () => {
    const base = { author: "atlas", authorKind: "bot" as const, at: 10, text: "hi" };
    const rows = historyRows([
      { id: "e1", kind: "comment" as const, ...base, attachments: [image, log] },
      { id: "e2", kind: "comment" as const, ...base, at: 20, text: "plain" },
      { id: "e3", kind: "created" as const, ...base, at: 30, text: "made" },
    ]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("e1")?.attachments).toEqual([image, log]);
    expect(byId.get("e2")?.attachments).toEqual([]);
    expect(byId.get("e3")?.attachments).toEqual([]);
  });
});

describe("upload flow", () => {
  const file = (name: string, type = "text/plain") =>
    new File([name], name, { type }) as unknown as globalThis.File;

  function stubFetch(
    handler: (call: number, url: string, body: FormData) => { status: number; json: unknown },
  ) {
    const seen: { url: string; method: string; fileName: string }[] = [];
    let calls = 0;
    const fetchFn = (async (url: string, init: { method?: string; body?: FormData }) => {
      calls++;
      const entry = init.body?.get("file") as File;
      seen.push({ url, method: init.method ?? "GET", fileName: entry.name });
      const reply = handler(calls, url, init.body as FormData);
      return {
        ok: reply.status >= 200 && reply.status < 300,
        status: reply.status,
        json: async () => reply.json,
      } as Response;
    }) as typeof fetch;
    return { fetchFn, seen };
  }

  test("posts each file as form data to the item's attachments path", async () => {
    const { fetchFn, seen } = stubFetch(() => ({
      status: 201,
      json: {
        ok: true,
        eventId: "e9",
        attachmentId: "e9__0",
        filename: "a.txt",
        type: "text/plain",
        size: 5,
      },
    }));
    const result = await uploadOne(fetchFn, "itm_x", file("a.txt"));
    expect(result).toEqual({ ok: true, filename: "a.txt" });
    expect(seen).toEqual([
      { url: "/api/items/itm_x/attachments", method: "POST", fileName: "a.txt" },
    ]);
  });

  test("a server refusal comes back as its plain error for that file", async () => {
    const { fetchFn } = stubFetch(() => ({
      status: 413,
      json: { ok: false, error: "That file is too large. Attachments take up to 10 MB." },
    }));
    await expect(uploadOne(fetchFn, "itm_x", file("big.bin"))).resolves.toEqual({
      ok: false,
      filename: "big.bin",
      error: "That file is too large. Attachments take up to 10 MB.",
    });
  });

  test("a dead server reads as not attached", async () => {
    const fetchFn = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(uploadOne(fetchFn, "itm_x", file("a.txt"))).resolves.toEqual({
      ok: false,
      filename: "a.txt",
      error: "The board server is not reachable. The file was not attached.",
    });
  });

  test("files attach in order and one failure keeps the others", async () => {
    const { fetchFn, seen } = stubFetch((call) =>
      call === 2
        ? { status: 502, json: { ok: false, error: "Could not attach the file. Try again." } }
        : {
            status: 201,
            json: {
              ok: true,
              eventId: "e9",
              attachmentId: "e9__0",
              filename: "x",
              type: "text/plain",
              size: 1,
            },
          },
    );
    const result = await attachFilesInOrder(fetchFn, "itm_x", [
      file("one.txt"),
      file("two.txt"),
      file("three.txt"),
    ]);
    expect(result.saved).toBe(2);
    expect(result.failures).toEqual([
      { filename: "two.txt", error: "Could not attach the file. Try again." },
    ]);
    expect(seen.map((s) => s.fileName)).toEqual(["one.txt", "two.txt", "three.txt"]);
  });
});
