import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { request } from "node:http";

const PORT = 43_000 + Math.floor(Math.random() * 1_000);
let server: ReturnType<typeof Bun.spawn>;

/** GET with an exact Host header (fetch would rewrite it). */
function get(path: string, host: string): Promise<{ status: number; body: string }> {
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
    env: { ...process.env, PORT: String(PORT), ORCA_BOARD_FIXTURE: "fixtures/items.json" },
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

describe("Host header check", () => {
  test.each([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`])(
    "serves the API to %s",
    async (host) => {
      const { status, body } = await get("/api/items", host);
      expect(status).toBe(200);
      expect(JSON.parse(body).ok).toBe(true);
    },
  );

  test("serves the page to a loopback host", async () => {
    const { status, body } = await get("/", `localhost:${PORT}`);
    expect(status).toBe(200);
    expect(body).toContain("<html");
  });

  test("the page's scripts and styles load from /", async () => {
    const { body } = await get("/", `localhost:${PORT}`);
    const assets = [...body.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map((m) => m[1] ?? "");
    expect(assets.length).toBeGreaterThan(0);
    for (const asset of assets) {
      const { status } = await get(new URL(asset, "http://x/").pathname, `localhost:${PORT}`);
      expect(status).toBe(200);
    }
  });

  test.each([
    "evil.example",
    `evil.example:${PORT}`,
    `127.0.0.1.evil.example:${PORT}`,
    `localhost:${PORT + 1}`,
    "127.0.0.1",
  ])("rejects %s", async (host) => {
    for (const path of ["/", "/api/items", "/missing"]) {
      const { status } = await get(path, host);
      expect(status).toBe(403);
    }
  });
});
