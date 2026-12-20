import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 45_000 + Math.floor(Math.random() * 1_000);
let server: ReturnType<typeof Bun.spawn>;

/** One request with an exact Host header (fetch would rewrite it). */
function call(
  port: number,
  path: string,
  host = `127.0.0.1:${port}`,
  method = "GET",
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host } }, (res) => {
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

const get = (path: string, host = `127.0.0.1:${PORT}`) => call(PORT, path, host);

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
    expect(json.detail.runs[0].error).toBe("The run could not start.");
    expect(json.detail.runs[0].error).not.toContain("fake launch text");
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

describe("HEAD /api/automations/:id", () => {
  const STUB_PORT = 46_000 + Math.floor(Math.random() * 1_000);
  let stubServer: ReturnType<typeof Bun.spawn>;
  let stubDir: string;
  let logPath: string;

  beforeAll(async () => {
    stubDir = mkdtempSync(join(tmpdir(), "orca-board-head-"));
    logPath = join(stubDir, "calls.log");
    const stubPath = join(stubDir, "orca-stub.sh");
    writeFileSync(logPath, "");
    writeFileSync(
      stubPath,
      [
        "#!/bin/sh",
        `echo "$@" >> ${logPath}`,
        `printf '%s' '{"ok":false,"error":{"code":"runtime_error","message":"Automation not found."}}'`,
        "exit 1",
        "",
      ].join("\n"),
    );
    chmodSync(stubPath, 0o755);
    stubServer = Bun.spawn(["bun", "src/server.ts"], {
      env: {
        ...process.env,
        PORT: String(STUB_PORT),
        ORCA_BOARD_FIXTURE: "",
        ORCA_CLI: stubPath,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    const reader = (stubServer.stdout as ReadableStream<Uint8Array>).getReader();
    let out = "";
    while (!out.includes("orca-board on")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`server exited: ${out}`);
      out += new TextDecoder().decode(value);
    }
    reader.releaseLock();
  });

  afterAll(() => {
    stubServer.kill();
  });

  test("HEAD makes no CLI calls while GET still runs show and runs", async () => {
    const before = (await call(STUB_PORT, "/api/automations/atm_1")).status;
    expect(before).toBe(404);
    const getLog = readFileSync(logPath, "utf8");
    expect(getLog).toContain("automations show --id atm_1 --json");

    writeFileSync(logPath, "");
    const head = await call(STUB_PORT, "/api/automations/atm_1", undefined, "HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    expect(readFileSync(logPath, "utf8")).toBe("");
  });
});
