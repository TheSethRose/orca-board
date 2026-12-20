import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { request } from "node:http";

const PORT = 44_000 + Math.floor(Math.random() * 1_000);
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

describe("GET /api/items/:uid", () => {
  test("serves fixture details to a loopback host", async () => {
    const { status, body } = await get("/api/items/itm_101", `localhost:${PORT}`);
    expect(status).toBe(200);
    const json = JSON.parse(body);
    expect(json.ok).toBe(true);
    expect(json.item.id).toBe("itm_101");
    expect(json.item.history.length).toBe(7);
  });

  test("resolves the Depends on chain against the full fixture list", async () => {
    const { item } = JSON.parse((await get("/api/items/itm_eng_38")).body);
    expect(item.dependencies.prerequisites).toEqual([
      expect.objectContaining({
        label: "Eng-Lead #37",
        itemId: "itm_eng_37",
        status: "planned",
        statusLabel: "Planned",
        satisfied: false,
        missing: false,
      }),
    ]);
    expect(item.dependencies.blockedLabel).toBe("Blocked by Eng-Lead #37");
    expect(item.dependencies.loop).toBe(false);
  });

  test("fixture times line up with the card's time on the board", async () => {
    const list = JSON.parse((await get("/api/items")).body);
    const card = list.items.find((i: { id: string }) => i.id === "itm_101");
    const { item } = JSON.parse((await get("/api/items/itm_101")).body);
    expect(item.changedAt).toBe(card.changedAt);
    expect(item.history.at(-1).at).toBe(card.changedAt);
  });

  test.each(["evil.example", `evil.example:${PORT}`, "127.0.0.1"])(
    "rejects host %s",
    async (host) => {
      const { status } = await get("/api/items/itm_101", host);
      expect(status).toBe(403);
    },
  );

  test.each(["--help", "a%20b", "a.b", "%2D%2Dhelp"])("rejects uid %s with 400", async (uid) => {
    const { status, body } = await get(`/api/items/${uid}`);
    expect(status).toBe(400);
    expect(JSON.parse(body)).toEqual({ ok: false, error: expect.any(String) });
  });

  test("an unknown uid is 404", async () => {
    const { status, body } = await get("/api/items/itm_999");
    expect(status).toBe(404);
    expect(JSON.parse(body).ok).toBe(false);
  });
});
