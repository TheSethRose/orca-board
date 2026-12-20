import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BunRequest } from "bun";
import {
  AnswerFailedError,
  type AnswerResponse,
  AnswerValidationError,
  AnswerWakeError,
  answerItem,
  parseAnswerInput,
  wakeItemOwner,
} from "./answer";
import type { Item, ItemsResponse } from "./board";
import index from "./client/index.html";
import {
  type ItemDetail,
  type ItemDetailResponse,
  ItemNotFoundError,
  isValidUid,
  readDetailFixture,
} from "./detail";
import { readFixture } from "./fixture";
import {
  CHIEF_DONE_MEANS,
  CreateFailedError,
  CreateUncertainError,
  createChiefItem,
  isLoopbackAddress,
  type NewCardInput,
  type NewCardResponse,
  NewCardValidationError,
  parseNewCardInput,
  readWakeUrl,
  wakeChief,
} from "./new-card";
import {
  fetchAllItems,
  fetchItemDetail,
  READ_DEADLINE_MS,
  type ReadResult,
  spawnRunner,
} from "./orca";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4317);
const CLI = process.env.ORCA_CLI || process.env.ORCA_CLI_COMMAND || "orca";
const FIXTURE = process.env.ORCA_BOARD_FIXTURE && resolve(process.env.ORCA_BOARD_FIXTURE);
/** Fake details for fixture mode; defaults to item-detail.json next to the list fixture. */
const DETAIL_FIXTURE =
  FIXTURE &&
  resolve(process.env.ORCA_BOARD_DETAIL_FIXTURE || join(dirname(FIXTURE), "item-detail.json"));
/** Where the wake URL lives; read again on every new card, so a change needs no restart. */
const WAKE_URL_FILE = process.env.ORCA_BOARD_WAKE_URL_FILE
  ? resolve(process.env.ORCA_BOARD_WAKE_URL_FILE)
  : join(homedir(), ".config", "orca-board", "wake-url");
const TIMEOUT_MS = Number(process.env.ORCA_CLI_TIMEOUT_MS ?? 20_000);
const READ_TIMEOUT_MS = Number(process.env.ORCA_READ_TIMEOUT_MS ?? READ_DEADLINE_MS);
/** Several open tabs share one CLI read inside this window. */
const CACHE_MS = 5_000;
/** Repeat opens of the same card share one CLI read inside this window. */
const DETAIL_CACHE_MS = 3_000;

const PRODUCTION = process.env.NODE_ENV === "production";
const run = spawnRunner(CLI, TIMEOUT_MS);

/** Cards added while in fixture mode, kept in memory so the board shows them after a refresh. */
const fixtureCreated: Item[] = [];
/** Details for fixture-created cards, keyed by uid, so their detail modal works too. */
const fixtureCreatedDetails = new Map<string, ItemDetail>();
/** Fixture items answered in memory: they read as In progress with no pending question. */
const fixtureAnswered = new Set<string>();
/** Fixture answers by uid, so a retry of the same submission is wake-only, never a conflict. */
const fixtureAnswers = new Map<string, { answer: string; questionId: string | null }>();

async function load(): Promise<ReadResult> {
  if (FIXTURE) {
    const base = await readFixture(await Bun.file(FIXTURE).text(), Date.now());
    const items = base.items.map((item) =>
      fixtureAnswered.has(item.id)
        ? { ...item, status: "in_progress" as const, question: null }
        : item,
    );
    return { ...base, items: [...items, ...fixtureCreated] };
  }
  return fetchAllItems(run, { deadlineMs: READ_TIMEOUT_MS });
}

function createFixtureItem(input: NewCardInput): number {
  const number = 999 - fixtureCreated.length;
  const uid = `itm_new_${number}`;
  const changedAt = Date.now();
  fixtureCreated.push({
    id: uid,
    number,
    title: input.title,
    status: "planned",
    owner: "Chief",
    assignee: null,
    doneMeans: CHIEF_DONE_MEANS,
    changedAt,
    closedAt: null,
    pr: null,
    question: null,
  });
  fixtureCreatedDetails.set(uid, {
    id: uid,
    title: input.title,
    status: "planned",
    statusLabel: "Planned",
    number,
    owner: "Chief",
    assignee: null,
    changedAt,
    doneMeans: CHIEF_DONE_MEANS,
    description: input.details.trim() ? input.details : null,
    question: null,
    prs: [],
    links: [],
    history: [
      {
        id: "e1",
        kind: "created",
        text: "Created in Planned.",
        author: "You",
        authorKind: "you",
        at: changedAt,
      },
    ],
  });
  return number;
}

let cached: { at: number; body: ItemsResponse } | null = null;
let inFlight: { generation: number; promise: Promise<ItemsResponse> } | null = null;
/** Bumped on every successful save, so a read that started before the save cannot refill the cache. */
let readGeneration = 0;

function invalidateReads() {
  readGeneration++;
  cached = null;
  inFlight = null;
}

async function items(): Promise<ItemsResponse> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.body;
  if (inFlight && inFlight.generation === readGeneration) return inFlight.promise;
  const generation = readGeneration;
  const holder: { promise?: Promise<ItemsResponse> } = {};
  const promise = load()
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
      // A save landed while this read ran: serve these callers, but cache nothing stale.
      if (generation === readGeneration) cached = { at: Date.now(), body };
      if (inFlight?.promise === holder.promise) inFlight = null;
      return body;
    });
  holder.promise = promise;
  inFlight = { generation, promise };
  return promise;
}

async function loadDetail(uid: string): Promise<ItemDetail> {
  if (FIXTURE) {
    const made = fixtureCreatedDetails.get(uid);
    if (made) return made;
  }
  if (FIXTURE && DETAIL_FIXTURE) {
    // The cached list read gives the card's shifted time, so the details match the card.
    const [list, details] = await Promise.all([items(), Bun.file(DETAIL_FIXTURE).text()]);
    const card = list.ok ? list.items.find((item) => item.id === uid) : undefined;
    const detail = readDetailFixture(details, uid, card?.changedAt ?? null);
    return fixtureAnswered.has(uid)
      ? { ...detail, status: "in_progress" as const, statusLabel: "In progress", question: null }
      : detail;
  }
  return fetchItemDetail(run, uid, { deadlineMs: TIMEOUT_MS });
}

interface DetailReply {
  status: number;
  body: ItemDetailResponse;
}

const detailCache = new Map<string, { at: number; reply: DetailReply }>();
const detailInFlight = new Map<string, Promise<DetailReply>>();

async function itemDetail(uid: string): Promise<DetailReply> {
  const now = Date.now();
  for (const [key, entry] of detailCache) {
    if (now - entry.at >= DETAIL_CACHE_MS) detailCache.delete(key);
  }
  const hit = detailCache.get(uid);
  if (hit) return hit.reply;
  let pending = detailInFlight.get(uid);
  if (!pending) {
    pending = loadDetail(uid)
      .then((item): DetailReply => ({ status: 200, body: { ok: true, item } }))
      .catch((error: unknown): DetailReply => {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof ItemNotFoundError) {
          return { status: 404, body: { ok: false, error: message } };
        }
        console.error(`[orca-board] ${message}`);
        return { status: 502, body: { ok: false, error: message } };
      })
      .then((reply) => {
        // Only the current in-flight read may fill the cache: an answer invalidates
        // mid-read by dropping the entry, and this older completion must not then
        // serve its pre-answer reply as fresh.
        if (detailInFlight.get(uid) === pending) {
          detailCache.set(uid, { at: Date.now(), reply });
          detailInFlight.delete(uid);
        }
        return reply;
      });
    detailInFlight.set(uid, pending);
  }
  return pending;
}

/** A browser save must come from this board's own origin. No Origin header (curl) is fine. */
function hasForeignOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  const host = (req.headers.get("host") ?? "").toLowerCase();
  return origin.toLowerCase() !== `http://${host}`;
}

function isJsonRequest(req: Request): boolean {
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  return type.split(";")[0]?.trim() === "application/json";
}

/**
 * Handles POST /api/items: rejects foreign origins and non-JSON bodies, validates the title,
 * creates Chief's item (or a fixture card in fixture mode), then tries to wake Chief. In
 * fixture mode no wake file is read and nothing is sent. A missing or failing wake still
 * counts as saved.
 */
async function createCard(req: Request): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const json = (status: number, body: NewCardResponse) => Response.json(body, { status, headers });
  if (hasForeignOrigin(req)) {
    return json(403, { ok: false, error: "This save did not come from the board page." });
  }
  if (!isJsonRequest(req)) {
    return json(415, { ok: false, error: "Send the save as JSON." });
  }
  let input: NewCardInput;
  try {
    input = parseNewCardInput(await req.json().catch(() => null));
  } catch (error) {
    const message =
      error instanceof NewCardValidationError
        ? error.message
        : "Send the title and details as JSON.";
    return json(400, { ok: false, error: message });
  }
  let number: number;
  try {
    number = FIXTURE ? createFixtureItem(input) : await createChiefItem(run, input);
  } catch (error) {
    if (error instanceof CreateUncertainError) {
      console.error(
        "[orca-board] The new card reply could not be read after a successful CLI exit.",
      );
      // The item may exist, so drop any pre-save list read exactly like a confirmed save.
      // No wake attempt here: the item number is unknown.
      invalidateReads();
      return json(502, {
        ok: false,
        error: "This card may already have been saved. Check the board before trying again.",
        code: "uncertain",
      });
    }
    const failed = error instanceof CreateFailedError ? error : undefined;
    const where = failed?.stage
      ? ` (${failed.stage}${failed.exitCode !== undefined ? `, exit ${failed.exitCode}` : ""})`
      : "";
    console.error(
      `[orca-board] Could not create the new card item${where}.${failed?.detail ? ` ${failed.detail}` : ""}`,
    );
    return json(502, { ok: false, error: "Could not save the card. Try again." });
  }
  // The board refreshes right after a save, so never serve a pre-save read again,
  // not even one that is still in flight.
  invalidateReads();
  let woken = false;
  if (!FIXTURE) {
    const wakeUrl = await readWakeUrl(WAKE_URL_FILE);
    woken = wakeUrl ? await wakeChief({ url: wakeUrl, number, title: input.title }) : false;
  }
  return json(201, { ok: true, number, title: input.title, woken });
}

/** The one log format for the answer path: fixed stage and code only, never CLI text. */
function logAnswerFailure(
  prefix: "answer_failed" | "answer_wake_failed",
  error: AnswerFailedError | AnswerWakeError,
) {
  const exit = error.exitCode !== undefined ? ` exit=${error.exitCode}` : "";
  console.error(`[orca-board] ${prefix} stage=${error.stage} code=${error.code}${exit}`);
}

/**
 * True when a fresh detail read shows this exact answer already recorded for the
 * named question: a comment after the ask event carrying the answer text, with the
 * question no longer pending. A retry then re-delivers only the wake.
 */
function answerAlreadyRecorded(detail: ItemDetail, questionId: string | null, answer: string) {
  if (questionId === null) return false;
  if (detail.question && detail.question.id === questionId) return false;
  const askAt = detail.history.findIndex((entry) => entry.id === questionId);
  if (askAt < 0) return false;
  return detail.history
    .slice(askAt + 1)
    .some((entry) => entry.kind === "comment" && entry.text.trim() === answer);
}

/**
 * Handles POST /api/items/:uid/answers with the same guards as a save: rejects foreign
 * origins and non-JSON bodies before reading the body. The item is then re-read
 * fresh (never from cache) and the submission is bound to the question it names: a
 * stale or already-answered question is a plain conflict with no write, unless the
 * same answer is already recorded for it, in which case only the wake is retried.
 * Records through the CLI (or, in fixture mode, in memory only) and drops every
 * cached read of the item.
 */
async function answerCard(req: Request, uid: string): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const json = (status: number, body: AnswerResponse) => Response.json(body, { status, headers });
  const conflict = () => json(409, { ok: false, error: "That item is not waiting for an answer." });
  if (hasForeignOrigin(req)) {
    return json(403, { ok: false, error: "This answer did not come from the board page." });
  }
  if (!isJsonRequest(req)) {
    return json(415, { ok: false, error: "Send the answer as JSON." });
  }
  let input: { answer: string; questionId: string | null };
  try {
    input = parseAnswerInput(await req.json().catch(() => null));
  } catch (error) {
    const message =
      error instanceof AnswerValidationError ? error.message : "Send the answer as JSON.";
    return json(400, { ok: false, error: message });
  }

  const invalidate = () => {
    // The board refreshes right after an answer, so never serve a pre-answer read again.
    invalidateReads();
    detailCache.delete(uid);
    detailInFlight.delete(uid);
  };

  if (FIXTURE) {
    const stored = fixtureAnswers.get(uid);
    if (stored) {
      // A retry of the recorded submission needs no new write and wakes nobody.
      return stored.answer === input.answer &&
        (input.questionId === null ||
          stored.questionId === null ||
          stored.questionId === input.questionId)
        ? json(200, { ok: true, state: "answered" })
        : conflict();
    }
    let detail: ItemDetail;
    try {
      detail = await loadDetail(uid);
    } catch (error) {
      if (error instanceof ItemNotFoundError) {
        return json(404, { ok: false, error: "That item is no longer on the board." });
      }
      throw error;
    }
    const pending = detail.question;
    const bound =
      detail.status === "needs_you" &&
      pending !== null &&
      (input.questionId === null || pending.id === null || input.questionId === pending.id);
    if (!bound) return conflict();
    fixtureAnswers.set(uid, {
      answer: input.answer,
      questionId: input.questionId ?? pending.id,
    });
    fixtureAnswered.add(uid);
    invalidate();
    return json(200, { ok: true, state: "answered" });
  }

  let detail: ItemDetail;
  try {
    detail = await loadDetail(uid);
  } catch (error) {
    if (error instanceof ItemNotFoundError) {
      return json(404, { ok: false, error: "That item is no longer on the board." });
    }
    console.error("[orca-board] answer_failed stage=lookup code=unavailable");
    return json(502, { ok: false, error: "Could not send the answer. Try again." });
  }
  const pending = detail.question;
  const bound =
    detail.status === "needs_you" &&
    pending !== null &&
    (input.questionId === null || pending.id === null || input.questionId === pending.id);

  if (!bound && !answerAlreadyRecorded(detail, input.questionId, input.answer)) {
    return conflict();
  }

  const wakeOnly = async (): Promise<Response> => {
    try {
      await wakeItemOwner(run, {
        owner: detail.owner,
        number: detail.number,
        answer: input.answer,
      });
    } catch (error) {
      if (!(error instanceof AnswerWakeError)) throw error;
      logAnswerFailure("answer_wake_failed", error);
      invalidate();
      return json(200, { ok: true, state: "recorded_not_woken" });
    }
    invalidate();
    return json(200, { ok: true, state: "answered" });
  };
  if (!bound) return wakeOnly();

  try {
    await answerItem(run, {
      uid,
      owner: detail.owner,
      number: detail.number,
      answer: input.answer,
    });
  } catch (error) {
    if (error instanceof AnswerWakeError) {
      // Recorded, but the wake mail failed: say so distinctly so the client can retry
      // the wake alone, and log only the fixed stage and code.
      logAnswerFailure("answer_wake_failed", error);
      invalidate();
      return json(200, { ok: true, state: "recorded_not_woken" });
    }
    if (!(error instanceof AnswerFailedError)) throw error;
    logAnswerFailure("answer_failed", error);
    if (error.stage === "record" && error.code === "timeout") {
      // The write may have committed before the CLI stopped answering. Refresh the
      // board behind the client's draft; a retry re-reads fresh and at most wakes.
      invalidate();
      return json(502, {
        ok: false,
        error: "This answer may already have been recorded. Check the board before trying again.",
        code: "uncertain",
      });
    }
    return json(502, { ok: false, error: "Could not send the answer. Try again." });
  }
  invalidate();
  return json(200, { ok: true, state: "answered" });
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

/** The peer address itself must be loopback too, not only the Host header. */
function isLoopbackRequest(req: Request): boolean {
  return isLoopbackAddress(server.requestIP(req)?.address);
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
      POST: async (req) => {
        if (!isLoopbackHost(req) || !isLoopbackRequest(req)) return forbidden();
        return createCard(req);
      },
    },
    "/api/items/:uid": {
      // The computed page route widens every route's params to a string record.
      GET: async (req: BunRequest<string>) => {
        if (!isLoopbackHost(req)) return forbidden();
        const headers = { "cache-control": "no-store" };
        const uid = req.params.uid ?? "";
        if (!isValidUid(uid)) {
          const body: ItemDetailResponse = { ok: false, error: "That item id is not valid." };
          return Response.json(body, { status: 400, headers });
        }
        const { status, body } = await itemDetail(uid);
        return Response.json(body, { status, headers });
      },
    },
    "/api/items/:uid/answers": {
      POST: async (req: BunRequest<string>) => {
        if (!isLoopbackHost(req) || !isLoopbackRequest(req)) return forbidden();
        const uid = req.params.uid ?? "";
        if (!isValidUid(uid)) {
          const body: AnswerResponse = { ok: false, error: "That item id is not valid." };
          return Response.json(body, { status: 400, headers: { "cache-control": "no-store" } });
        }
        return answerCard(req, uid);
      },
    },
  },
  fetch: (req) => (isLoopbackHost(req) ? new Response("Not found", { status: 404 }) : forbidden()),
});

console.log(`orca-board on ${server.url} (${FIXTURE ? `fixture ${FIXTURE}` : `CLI \`${CLI}\``})`);
