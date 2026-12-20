import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { request } from "node:http";
import { connect } from "node:net";
import { fetchOwnAsset } from "../src/own-asset";

const PORT = 43_000 + Math.floor(Math.random() * 1_000);
const TS_HOST = "seths-m3-pro.tail2921d0.ts.net";
const TS_ORIGIN = `https://${TS_HOST}:4317`;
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

/**
 * POST JSON with an exact Host header and an optional Origin header. The server is in fixture
 * mode, so an accepted save only creates an in-memory card: no real item is ever touched.
 */
function postCard(
  host: string,
  origin: string | undefined,
  title: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: PORT,
        path: "/api/items",
        method: "POST",
        headers: {
          host,
          "content-type": "application/json",
          ...(origin !== undefined ? { origin } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ title }));
  });
}

/** GET over a raw socket with no Host header at all (HTTP/1.0 does not require one). */
function getWithoutHost(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: PORT }, () => {
      socket.write(`GET ${path} HTTP/1.0\r\n\r\n`);
    });
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk;
    });
    socket.on("end", () => {
      const status = Number(text.match(/^HTTP\/\d\.\d (\d{3})/)?.[1] ?? 0);
      const at = text.indexOf("\r\n\r\n");
      resolve({ status, body: at === -1 ? text : text.slice(at + 4) });
    });
    socket.on("error", reject);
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

describe("Tailscale host", () => {
  test.each([TS_HOST, `${TS_HOST}:4317`, TS_HOST.toUpperCase(), `${TS_HOST.toUpperCase()}:4317`])(
    "serves the API to %s",
    async (host) => {
      const { status, body } = await get("/api/items", host);
      expect(status).toBe(200);
      expect(JSON.parse(body).ok).toBe(true);
    },
  );

  test("serves the page to the Tailscale host", async () => {
    for (const host of [TS_HOST, `${TS_HOST}:4317`]) {
      const { status, body } = await get("/", host);
      expect(status).toBe(200);
      expect(body).toContain("<html");
    }
  });

  test.each([
    "evil-seths-m3-pro.tail2921d0.ts.net.evil.example",
    "seths-m3-pro.tail2921d0.ts.net.evil.example",
    "seths-m3-pro.tail2921d0.ts.net.evil.example:4317",
    `sub.${TS_HOST}:4317`,
    `${TS_HOST}:9999`,
    `${TS_HOST}:${PORT}`,
    `${TS_HOST}.:4317`,
  ])("rejects %s", async (host) => {
    for (const path of ["/", "/api/items", "/missing"]) {
      const { status } = await get(path, host);
      expect(status).toBe(403);
    }
  });

  test("a missing Host header is still forbidden", async () => {
    const { status } = await getWithoutHost("/api/items");
    expect(status).toBe(403);
  });
});

describe("Tailscale origin on writes", () => {
  const allowed: Array<[string, string, string | undefined]> = [
    ["the https origin on the port Host", `${TS_HOST}:4317`, TS_ORIGIN],
    ["the https origin on the bare Host", TS_HOST, TS_ORIGIN],
    ["an uppercase https origin", `${TS_HOST}:4317`, TS_ORIGIN.toUpperCase()],
    ["no Origin header, as today", `${TS_HOST}:4317`, undefined],
    ["the loopback same origin, as today", `127.0.0.1:${PORT}`, `http://127.0.0.1:${PORT}`],
    ["a blank Origin header on a loopback Host, as today", `127.0.0.1:${PORT}`, ""],
  ];

  for (const [label, host, origin] of allowed) {
    test(`saves with ${label}`, async () => {
      const { status, body } = await postCard(host, origin, `Origin test: ${label}`);
      expect(status).toBe(201);
      expect(JSON.parse(body).ok).toBe(true);
    });
  }

  const rejected: Array<[string, string, string]> = [
    ["a foreign origin", `${TS_HOST}:4317`, "https://evil.example"],
    ["a lookalike-suffix origin", `${TS_HOST}:4317`, `https://${TS_HOST}.evil.example:4317`],
    ["the Tailscale name on a wrong origin port", `${TS_HOST}:4317`, `https://${TS_HOST}:9999`],
    ["http on a wrong Tailscale port", `${TS_HOST}:4317`, `http://${TS_HOST}:9999`],
    ["an http origin on the Tailscale port Host", `${TS_HOST}:4317`, `http://${TS_HOST}:4317`],
    ["an http origin on the bare Tailscale Host", TS_HOST, `http://${TS_HOST}`],
    ["an https origin with no port on the Tailscale Host", `${TS_HOST}:4317`, `https://${TS_HOST}`],
    ["the https Tailscale origin on a loopback Host", `127.0.0.1:${PORT}`, TS_ORIGIN],
    ["the https Tailscale origin on a wrong-port Host", `${TS_HOST}:9999`, TS_ORIGIN],
    ["a blank Origin header on the Tailscale port Host", `${TS_HOST}:4317`, ""],
    ["a blank Origin header on the bare Tailscale Host", TS_HOST, ""],
    ["a whitespace Origin header on the Tailscale Host", `${TS_HOST}:4317`, " "],
  ];

  for (const [label, host, origin] of rejected) {
    test(`refuses a save with ${label}`, async () => {
      const { status } = await postCard(host, origin, `Origin refused: ${label}`);
      expect(status).toBe(403);
    });
  }
});

describe("Static assets behind the Host check", () => {
  const firstAssetPath = async (): Promise<string> => {
    const { status, body } = await get("/", `localhost:${PORT}`);
    expect(status).toBe(200);
    const asset = [...body.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)][0]?.[1] ?? "";
    expect(asset.length).toBeGreaterThan(0);
    return new URL(asset, "http://x/").pathname;
  };

  test("rejects an unknown host on an asset path", async () => {
    const { status, body } = await get(await firstAssetPath(), "evil.example");
    expect(status).toBe(403);
    expect(body).toBe("Forbidden host");
  });

  test.each([
    `127.0.0.1:${PORT}`,
    `localhost:${PORT}`,
    TS_HOST,
    `${TS_HOST}:4317`,
    `${TS_HOST.toUpperCase()}:4317`,
  ])("serves assets to %s", async (host) => {
    const { status } = await get(await firstAssetPath(), host);
    expect(status).toBe(200);
  });

  test("rejects a lookalike host on an asset path", async () => {
    const { status } = await get(await firstAssetPath(), `${TS_HOST}.evil.example:4317`);
    expect(status).toBe(403);
  });

  test("missing asset paths stay 404 for allowed hosts and 403 for unknown hosts", async () => {
    for (const host of [`localhost:${PORT}`, TS_HOST, `${TS_HOST}:4317`]) {
      expect((await get("/missing-asset.js", host)).status).toBe(404);
    }
    expect((await get("/missing-asset.js", "evil.example")).status).toBe(403);
    expect((await get("/missing", `${TS_HOST}:4317`)).status).toBe(404);
  });
});

describe("Asset paths cannot fetch caller-chosen URLs", () => {
  test("refuses external and traversal asset paths for allowed hosts", async () => {
    const attempts = [
      "/_board_asset/https://evil.example/x.js",
      "/_board_asset//evil.example/x.js",
      "/_board_asset/_bun/../api/items.js",
      "/_board_asset/%2e%2e/%2e%2e/api/items.js",
      "/_board_asset/_bun/%2e%2e/api/items.js",
    ];
    for (const path of attempts) {
      expect((await get(path, `localhost:${PORT}`)).status).toBe(404);
      expect((await get(path, `${TS_HOST}:4317`)).status).toBe(404);
    }
  });

  test("refuses external asset paths for unknown hosts", async () => {
    const { status, body } = await get("/_board_asset//evil.example/x.js", "evil.example");
    expect(status).toBe(403);
    expect(body).toBe("Forbidden host");
  });
});

describe("Own-asset fetch against a stub upstream", () => {
  test("does not follow a redirect to another host", async () => {
    let evilHits = 0;
    const evil = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        evilHits += 1;
        return new Response("evil", { status: 200 });
      },
    });
    const redirector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.redirect(`http://127.0.0.1:${evil.port}/x.js`, 302);
      },
    });
    try {
      const url = new URL(`http://127.0.0.1:${redirector.port}/_bun/client/x.js`);
      await expect(fetchOwnAsset(url)).rejects.toThrow();
      expect(evilHits).toBe(0);
    } finally {
      redirector.stop(true);
      evil.stop(true);
    }
  });

  test("returns a plain own-origin asset", async () => {
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("asset-body", { headers: { "content-type": "text/css" } });
      },
    });
    try {
      const res = await fetchOwnAsset(new URL(`http://127.0.0.1:${stub.port}/_bun/asset/x.css`));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("asset-body");
    } finally {
      stub.stop(true);
    }
  });
});
