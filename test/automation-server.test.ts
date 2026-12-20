import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { request } from "node:http";

const PORT = 45_000 + Math.floor(Math.random() * 1_000);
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

describe("GET /api/automations/:id", () => {
  test("serves a fixture automation whose latest run failed", async () => {
    const { status, body } = await get("/api/automations/fake-2", `localhost:${PORT}`);
    expect(status).toBe(200);
    const json = JSON.parse(body);
    expect(json.ok).toBe(true);
    expect(json.detail.automation.name).toBe("Daily copy check");
    expect(json.detail.automation.schedule).toBe("Daily at 9:30");
    expect(json.detail.runs[0].status).toBe("failed");
    expect(json.detail.runs[0].error).toBe("The check could not read the draft page.");
  });

  test("a missing automation is a machine-readable not_found", async () => {
    const { status, body } = await get("/api/automations/fake-missing");
    expect(status).toBe(404);
    expect(JSON.parse(body)).toEqual({
      ok: false,
      code: "not_found",
      error: expect.any(String),
    });
  });

  test("an existing automation with no runs is ok with an empty list", async () => {
    const { status, body } = await get("/api/automations/fake-quiet");
    expect(status).toBe(200);
    const json = JSON.parse(body);
    expect(json.ok).toBe(true);
    expect(json.detail.automation.name).toBe("Monthly tidy");
    expect(json.detail.runs).toEqual([]);
  });

  test.each(["evil.example", `evil.example:${PORT}`, "127.0.0.1"])(
    "rejects host %s",
    async (host) => {
      const { status } = await get("/api/automations/fake-2", host);
      expect(status).toBe(403);
    },
  );

  test.each(["--help", "a%20b", "a.b", "%2D%2Dhelp"])("rejects id %s with 400", async (id) => {
    const { status, body } = await get(`/api/automations/${id}`);
    expect(status).toBe(400);
    expect(JSON.parse(body).ok).toBe(false);
  });
});
