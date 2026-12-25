import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COLUMNS } from "../src/board";
import { createLayoutStore, defaultLayout } from "../src/layout";

const DEFAULT_ORDER = COLUMNS.map((column) => column.key);

describe("shared layout store", () => {
  test("a missing file reads as the default layout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "board-layout-"));
    try {
      const store = createLayoutStore(join(dir, "layout.json"));
      expect(await store.read()).toEqual(defaultLayout());
      expect(defaultLayout()).toEqual({ order: DEFAULT_ORDER, hidden: [], hiddenBots: [] });
      expect(DEFAULT_ORDER).toEqual(["needs_you", "in_progress", "waiting", "planned", "done"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a damaged file falls back to the default layout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "board-layout-"));
    try {
      const path = join(dir, "layout.json");
      await writeFile(path, "not json{{{", "utf8");
      expect(await createLayoutStore(path).read()).toEqual(defaultLayout());
      await writeFile(path, '{"order":"done","hidden":7,"hiddenBots":"ember"}', "utf8");
      expect(await createLayoutStore(path).read()).toEqual(defaultLayout());
      await writeFile(path, '["done"]', "utf8");
      expect(await createLayoutStore(path).read()).toEqual(defaultLayout());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("write then read returns the same layout through a new store on the same file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "board-layout-"));
    try {
      const path = join(dir, "nested", "layout.json");
      const layout = {
        order: ["done", "planned", "needs_you", "in_progress", "waiting"],
        hidden: ["waiting"],
        hiddenBots: ["ember", "ghost-bot"],
        plannedBlockedOpen: true,
      };
      const saved = await createLayoutStore(path).write(layout);
      expect(saved).toEqual(layout);
      // A new store instance on the same file is the simulated restart.
      expect(await createLayoutStore(path).read()).toEqual(layout);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(layout);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("validation drops unknown columns and repeats, and keeps unknown bot names", async () => {
    const dir = await mkdtemp(join(tmpdir(), "board-layout-"));
    try {
      const store = createLayoutStore(join(dir, "layout.json"));
      const saved = await store.write({
        order: ["done", "ghost", "done", " planned ", 7, ""],
        hidden: ["waiting", "also_ghost", "waiting"],
        hiddenBots: ["ember", "ember", " nova ", 7, "", "ghost-bot"],
        plannedBlockedOpen: true,
      });
      expect(saved).toEqual({
        order: ["done", "planned"],
        hidden: ["waiting"],
        hiddenBots: ["ember", "nova", "ghost-bot"],
        plannedBlockedOpen: true,
      });
      expect(await store.read()).toEqual(saved);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the Blocked group round-trips open and closed, closed being the default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "board-layout-"));
    try {
      const store = createLayoutStore(join(dir, "layout.json"));
      expect((await store.read()).plannedBlockedOpen).toBeUndefined();
      const open = await store.write({ ...defaultLayout(), plannedBlockedOpen: true });
      expect(open.plannedBlockedOpen).toBe(true);
      expect((await createLayoutStore(join(dir, "layout.json")).read()).plannedBlockedOpen).toBe(
        true,
      );
      const closed = await store.write({ ...open, plannedBlockedOpen: false });
      expect(closed.plannedBlockedOpen).toBeUndefined();
      expect((await store.read()).plannedBlockedOpen).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const PORT = 44_000 + Math.floor(Math.random() * 1_000);
let dir: string;
let layoutFile: string;
let server: ReturnType<typeof Bun.spawn>;

/** One request with exact headers, so Host and Origin can be set as a browser would. */
function call(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: PORT, path, method, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const host = { host: `127.0.0.1:${PORT}` };
const json = { ...host, "content-type": "application/json" };

async function startServer() {
  server = Bun.spawn(["bun", "src/server.ts"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ORCA_BOARD_FIXTURE: "fixtures/items.json",
      ORCA_BOARD_LAYOUT_FILE: layoutFile,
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
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "board-layout-server-"));
  layoutFile = join(dir, "layout.json");
  await startServer();
});

afterAll(async () => {
  server.kill();
  await rm(dir, { recursive: true, force: true });
});

describe("GET and PUT /api/layout", () => {
  test("GET returns the default layout when no file exists yet", async () => {
    const { status, body } = await call("GET", "/api/layout", host);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ ok: true, layout: defaultLayout() });
  });

  test("PUT writes the cleaned layout and GET reads the same layout back", async () => {
    const layout = {
      order: ["done", "needs_you", "ghost", "done"],
      hidden: ["waiting"],
      hiddenBots: ["ember", "ember"],
      plannedBlockedOpen: true,
    };
    const put = await call("PUT", "/api/layout", json, JSON.stringify(layout));
    expect(put.status).toBe(200);
    const cleaned = {
      order: ["done", "needs_you"],
      hidden: ["waiting"],
      hiddenBots: ["ember"],
      plannedBlockedOpen: true,
    };
    expect(JSON.parse(put.body)).toEqual({ ok: true, layout: cleaned });
    const got = await call("GET", "/api/layout", host);
    expect(JSON.parse(got.body)).toEqual({ ok: true, layout: cleaned });
    expect(JSON.parse(await readFile(layoutFile, "utf8"))).toEqual(cleaned);
  });

  test("a foreign Origin is refused and leaves the saved layout unchanged", async () => {
    const before = (await call("GET", "/api/layout", host)).body;
    const { status } = await call(
      "PUT",
      "/api/layout",
      { ...json, origin: "https://evil.example" },
      JSON.stringify({ order: ["done"], hidden: [], hiddenBots: [] }),
    );
    expect(status).toBe(403);
    expect((await call("GET", "/api/layout", host)).body).toBe(before);
  });

  test("a non-JSON write and a malformed JSON write are refused", async () => {
    const plain = await call(
      "PUT",
      "/api/layout",
      { ...host, "content-type": "text/plain" },
      "order=done",
    );
    expect(plain.status).toBe(415);
    const broken = await call("PUT", "/api/layout", json, "not json");
    expect(broken.status).toBe(400);
  });

  test("an unknown Host is refused on read and write", async () => {
    expect((await call("GET", "/api/layout", { host: "evil.example" })).status).toBe(403);
    expect(
      (
        await call(
          "PUT",
          "/api/layout",
          { host: "evil.example", "content-type": "application/json" },
          "{}",
        )
      ).status,
    ).toBe(403);
  });

  test("a damaged layout file reads as the default, never a 500", async () => {
    await writeFile(layoutFile, "not json{{{", "utf8");
    const { status, body } = await call("GET", "/api/layout", host);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ ok: true, layout: defaultLayout() });
  });

  test("the layout survives a server restart on the same file", async () => {
    const layout = {
      order: ["planned", "done"],
      hidden: [],
      hiddenBots: ["nova"],
      plannedBlockedOpen: true,
    };
    const put = await call("PUT", "/api/layout", json, JSON.stringify(layout));
    expect(put.status).toBe(200);
    server.kill();
    await server.exited;
    await startServer();
    const got = await call("GET", "/api/layout", host);
    expect(JSON.parse(got.body)).toEqual({ ok: true, layout });
  });
});
