import { resolve } from "node:path";
import type { Item, ItemsResponse } from "./board";
import index from "./client/index.html";
import { readFixture } from "./fixture";
import { fetchAllItems, spawnRunner } from "./orca";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4317);
const CLI = process.env.ORCA_CLI || process.env.ORCA_CLI_COMMAND || "orca";
const FIXTURE = process.env.ORCA_BOARD_FIXTURE && resolve(process.env.ORCA_BOARD_FIXTURE);
const TIMEOUT_MS = Number(process.env.ORCA_CLI_TIMEOUT_MS ?? 20_000);
/** Several open tabs share one CLI read inside this window. */
const CACHE_MS = 5_000;

const PRODUCTION = process.env.NODE_ENV === "production";
const run = spawnRunner(CLI, TIMEOUT_MS);

async function load(): Promise<Item[]> {
  if (FIXTURE) return readFixture(await Bun.file(FIXTURE).text(), Date.now());
  return fetchAllItems(run);
}

let cached: { at: number; body: ItemsResponse } | null = null;
let inFlight: Promise<ItemsResponse> | null = null;

async function items(): Promise<ItemsResponse> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.body;
  inFlight ??= load()
    .then((list): ItemsResponse => ({ ok: true, items: list, fetchedAt: Date.now() }))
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

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  // Keep the connection open while a slow CLI read finishes or times out.
  idleTimeout: Math.min(255, Math.ceil(TIMEOUT_MS / 1000) + 10),
  development: !PRODUCTION,
  routes: {
    "/": index,
    "/api/items": {
      GET: async () => {
        const body = await items();
        return Response.json(body, {
          status: body.ok ? 200 : 502,
          headers: { "cache-control": "no-store" },
        });
      },
    },
  },
  fetch: () => new Response("Not found", { status: 404 }),
});

console.log(`orca-board on ${server.url} (${FIXTURE ? `fixture ${FIXTURE}` : `CLI \`${CLI}\``})`);
