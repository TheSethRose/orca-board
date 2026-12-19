import { resolve } from "node:path";
import type { ItemsResponse } from "./board";
import index from "./client/index.html";
import { readFixture } from "./fixture";
import { fetchAllItems, READ_DEADLINE_MS, type ReadResult, spawnRunner } from "./orca";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4317);
const CLI = process.env.ORCA_CLI || process.env.ORCA_CLI_COMMAND || "orca";
const FIXTURE = process.env.ORCA_BOARD_FIXTURE && resolve(process.env.ORCA_BOARD_FIXTURE);
const TIMEOUT_MS = Number(process.env.ORCA_CLI_TIMEOUT_MS ?? 20_000);
const READ_TIMEOUT_MS = Number(process.env.ORCA_READ_TIMEOUT_MS ?? READ_DEADLINE_MS);
/** Several open tabs share one CLI read inside this window. */
const CACHE_MS = 5_000;

const PRODUCTION = process.env.NODE_ENV === "production";
const run = spawnRunner(CLI, TIMEOUT_MS);

async function load(): Promise<ReadResult> {
  if (FIXTURE) {
    return readFixture(await Bun.file(FIXTURE).text(), Date.now());
  }
  return fetchAllItems(run, { deadlineMs: READ_TIMEOUT_MS });
}

let cached: { at: number; body: ItemsResponse } | null = null;
let inFlight: Promise<ItemsResponse> | null = null;

async function items(): Promise<ItemsResponse> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.body;
  inFlight ??= load()
    .then(
      ({ items, warning }): ItemsResponse => ({
        ok: true,
        items,
        fetchedAt: Date.now(),
        ...(warning ? { warning } : {}),
      }),
    )
    .catch((error: unknown): ItemsResponse => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[orca-board] ${message}`);
      return { ok: false, error: message, fetchedAt: Date.now() };
    })
    .then((body) => {
      cached = { at: Date.now(), body };
      inFlight = null;
      return body;
    });
  return inFlight;
}

/**
 * Blocks DNS rebinding: a page on another site can point its own hostname at 127.0.0.1, but the
 * browser still sends that hostname in the Host header, so only loopback names are served.
 */
const ALLOWED_HOSTS = new Set(
  ["127.0.0.1", "localhost", "[::1]"].flatMap((name) =>
    PORT === 80 ? [name, `${name}:${PORT}`] : [`${name}:${PORT}`],
  ),
);

function isLoopbackHost(req: Request): boolean {
  return ALLOWED_HOSTS.has((req.headers.get("host") ?? "").toLowerCase());
}

const forbidden = () => new Response("Forbidden host", { status: 403 });

/**
 * Bun serves HTML imports only as static routes, which skip any check. So the page lives at a
 * random path no one can guess, and "/" fetches it after the Host check.
 */
const PAGE_PATH = `/_page-${crypto.randomUUID()}`;

const server: ReturnType<typeof Bun.serve> = Bun.serve({
  hostname: HOST,
  port: PORT,
  // A full read can chain several CLI calls; keep the request open as long as Bun allows.
  idleTimeout: 255,
  development: !PRODUCTION,
  routes: {
    [PAGE_PATH]: index,
    "/": async (req) => {
      if (!isLoopbackHost(req)) return forbidden();
      const page = await fetch(new URL(PAGE_PATH, server.url));
      return new Response(page.body, page);
    },
    "/api/items": {
      GET: async (req) => {
        if (!isLoopbackHost(req)) return forbidden();
        const body = await items();
        return Response.json(body, {
          status: body.ok ? 200 : 502,
          headers: { "cache-control": "no-store" },
        });
      },
    },
  },
  fetch: (req) => (isLoopbackHost(req) ? new Response("Not found", { status: 404 }) : forbidden()),
});

console.log(`orca-board on ${server.url} (${FIXTURE ? `fixture ${FIXTURE}` : `CLI \`${CLI}\``})`);
