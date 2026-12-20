import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BunRequest } from "bun";
import {
  AnswerFailedError,
  type AnswerResponse,
  AnswerValidationError,
  AnswerWakeError,
  parseAnswerInput,
  recordAnswer,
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
    version: 1,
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
 * The specific recorded-answer comment event for a question, when a fresh read
 * establishes one: the comment after the ask event carrying the answer text and
 * immediately followed by the move out of Needs you. A lookalike comment (before
 * the ask, or with no such move after it) never counts. Returns its event id.
 */
function specificRecordedComment(
  detail: ItemDetail,
  questionId: string | null,
  answer: string,
): string | null {
  if (questionId === null) return null;
  const askAt = detail.history.findIndex((entry) => entry.id === questionId);
  if (askAt < 0) return null;
  for (let i = askAt + 1; i < detail.history.length; i++) {
    const entry = detail.history[i] as ItemDetail["history"][number];
    if (entry.kind !== "comment" || entry.text.trim() !== answer) continue;
    const next = detail.history[i + 1];
    if (next?.kind === "status" && next.text.startsWith("Needs you →")) return entry.id;
  }
  return null;
}

/** One wake-retry receipt: bound to one recorded answer, single-use, short-lived. */
interface WakeReceipt {
  uid: string;
  questionId: string;
  answerHash: string;
  commentEventId: string | null;
  owner: string;
  number: number | null;
  answer: string;
  expiresAt: number;
}

const wakeReceipts = new Map<string, WakeReceipt>();
const WAKE_RECEIPT_TTL_MS = 10 * 60_000;

/**
 * One actual write attempt by this process, ledgered from the moment the record
 * call starts: the item version used, the outcome, and the recorded comment's
 * event id once the write reply provides one. Wake receipts are issued only for
 * ledger entries, never from history scanning alone, so a lookalike comment or a
 * restarted process cannot mint one. Entries expire with the receipts.
 */
interface WriteAttempt {
  /** Unique per attempt, so overlapping submissions never mutate each other's entry. */
  id: string;
  uid: string;
  questionId: string;
  answerHash: string;
  answer: string;
  owner: string;
  number: number | null;
  version: number;
  commentEventId: string | null;
  outcome: "pending" | "uncertain" | "recorded_unwoken" | "waking" | "woken";
  expiresAt: number;
}

const writeAttempts = new Map<string, WriteAttempt>();
/** Identical submissions in flight server-side: joiners await, then re-read fresh. */
const answerFlights = new Map<string, Promise<unknown>>();

/**
 * The exact recorded comment for one ledgered attempt, when a fresh read proves
 * it: the specific comment after the attempt's ask, followed by the move out of
 * Needs you, at the version that write produces, and with the event id the write
 * returned when one is known. Version arithmetic: a version-checked record write
 * emits two events (the answer comment, then the move), each bumping the item
 * version by one, so a committed write lands at attempt.version + 2 (observed on
 * real CLI data: version 4 -> 6 across the comment and status events).
 */
function correlatedRecordedComment(entry: WriteAttempt, detail: ItemDetail): string | null {
  const commentId = specificRecordedComment(detail, entry.questionId, entry.answer);
  if (commentId === null) return null;
  if (detail.version !== entry.version + 2) return null;
  if (entry.commentEventId !== null && commentId !== entry.commentEventId) return null;
  return commentId;
}

const attemptKey = (uid: string, questionId: string, answerHash: string) =>
  `${uid}|${questionId}|${answerHash}`;

function ledgerEntry(uid: string, questionId: string | null, answer: string): WriteAttempt | null {
  if (questionId === null) return null;
  const now = Date.now();
  for (const [key, entry] of writeAttempts) {
    if (entry.expiresAt <= now) writeAttempts.delete(key);
  }
  return writeAttempts.get(attemptKey(uid, questionId, hashAnswer(answer))) ?? null;
}

function hashAnswer(answer: string): string {
  return new Bun.CryptoHasher("sha256").update(answer).digest("hex");
}

/**
 * Issues a fresh wake receipt for one recorded answer, replacing any earlier
 * receipt for the same binding so only the newest retry link works.
 */
function issueWakeReceipt(binding: Omit<WakeReceipt, "expiresAt">): string {
  const now = Date.now();
  for (const [token, receipt] of wakeReceipts) {
    if (
      receipt.expiresAt <= now ||
      (receipt.uid === binding.uid &&
        receipt.questionId === binding.questionId &&
        receipt.answerHash === binding.answerHash)
    ) {
      wakeReceipts.delete(token);
    }
  }
  const token = crypto.randomUUID();
  wakeReceipts.set(token, { ...binding, expiresAt: now + WAKE_RECEIPT_TTL_MS });
  return token;
}

const UNCERTAIN_MESSAGE =
  "This answer may already have been recorded. Check the board before trying again.";

/** The pending question is bound to this submission only when both ids are present and equal. */
function isBound(detail: ItemDetail, questionId: string | null, requireVersion: boolean): boolean {
  return (
    detail.status === "needs_you" &&
    detail.question !== null &&
    detail.question.id !== null &&
    questionId !== null &&
    questionId === detail.question.id &&
    (!requireVersion || detail.version !== null)
  );
}

/**
 * Handles POST /api/items/:uid/answers with the same guards as a save: rejects foreign
 * origins and non-JSON bodies before reading the body. The item is then re-read fresh
 * (never from cache) and the submission must name the currently pending question by
 * id, with the write version-checked against that same read: a missing id, a stale
 * or already-answered question is a plain conflict with no write. This route never
 * wakes by itself on a retry: when the specific recorded comment for the named
 * question is established, it issues a wake receipt for the wake-only endpoint and
 * writes nothing. Records through the CLI (or, in fixture mode, in memory only) and
 * drops every cached read of the item.
 */
async function answerCard(req: Request, uid: string): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const json = (status: number, body: AnswerResponse) => Response.json(body, { status, headers });
  const conflict = () => json(409, { ok: false, error: "That item is not waiting for an answer." });
  const uncertain = () => json(502, { ok: false, error: UNCERTAIN_MESSAGE, code: "uncertain" });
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
  const recordedNotWoken = (
    commentEventId: string | null,
    owner: string,
    number: number | null,
  ) => {
    const receipt = issueWakeReceipt({
      uid,
      questionId: input.questionId as string,
      answerHash: hashAnswer(input.answer),
      commentEventId,
      owner,
      number,
      answer: input.answer,
    });
    invalidate();
    return json(200, { ok: true, state: "recorded_not_woken", receipt });
  };

  if (FIXTURE) {
    // In fixture mode the recorded answer needs no wake and this route is never a
    // wake retry: a second submission for the item is a plain conflict.
    if (fixtureAnswers.has(uid)) return conflict();
    let detail: ItemDetail;
    try {
      detail = await loadDetail(uid);
    } catch (error) {
      if (error instanceof ItemNotFoundError) {
        return json(404, { ok: false, error: "That item is no longer on the board." });
      }
      throw error;
    }
    if (!isBound(detail, input.questionId, false)) return conflict();
    fixtureAnswers.set(uid, { answer: input.answer, questionId: input.questionId });
    fixtureAnswered.add(uid);
    invalidate();
    return json(200, { ok: true, state: "answered" });
  }

  // Single-flight identical submissions: a concurrent duplicate joins the attempt
  // already running for this exact item, question, and answer, then re-reads
  // fresh and answers from the completed outcome instead of writing again.
  const attemptReal = async (): Promise<Response> => {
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

    if (!isBound(detail, input.questionId, true)) {
      const entry = ledgerEntry(uid, input.questionId, input.answer);
      if (entry?.outcome === "waking") {
        // The wake for this exact answer is already sending; mint nothing.
        return json(409, { ok: false, error: "That answer is already sending." });
      }
      const commentEventId = specificRecordedComment(detail, input.questionId, input.answer);
      if (commentEventId !== null && entry?.outcome === "woken") {
        // This process recorded and already woke for this exact answer: already-sent,
        // with no new receipt and no second wake mail.
        invalidate();
        return json(200, { ok: true, state: "answered" });
      }
      // A timed-out attempt may borrow only its own exact write (correlated version
      // and event); a proven recorded-but-unwoken attempt needs only its specific
      // recorded comment established.
      const correlated =
        entry?.outcome === "uncertain" ? correlatedRecordedComment(entry, detail) : commentEventId;
      if (
        correlated !== null &&
        entry &&
        (entry.outcome === "uncertain" || entry.outcome === "recorded_unwoken")
      ) {
        // A ledgered attempt by this process, with its specific recorded comment
        // established: no write and no wake from this route, only a wake receipt
        // bound to that entry (and its comment event where known).
        entry.commentEventId = entry.commentEventId ?? correlated;
        return recordedNotWoken(entry.commentEventId, entry.owner, entry.number);
      }
      if (
        input.questionId !== null &&
        detail.history.some((entry) => entry.id === input.questionId)
      ) {
        // The named question exists in history but no ledgered, specifically-recorded
        // answer can be established: stay uncertain rather than waking on a lookalike
        // comment or minting a receipt from history alone.
        invalidate();
        return uncertain();
      }
      return conflict();
    }

    const version = detail.version as number;
    const questionId = input.questionId as string;
    const answerHash = hashAnswer(input.answer);
    const entry: WriteAttempt = {
      id: crypto.randomUUID(),
      uid,
      questionId,
      answerHash,
      answer: input.answer,
      owner: detail.owner,
      number: detail.number,
      version,
      commentEventId: null,
      outcome: "pending",
      expiresAt: Date.now() + WAKE_RECEIPT_TTL_MS,
    };
    writeAttempts.set(attemptKey(uid, questionId, answerHash), entry);
    // Cleanup removes only this attempt's entry, never a newer attempt's.
    const dropEntry = () => {
      if (writeAttempts.get(attemptKey(uid, questionId, answerHash)) === entry) {
        writeAttempts.delete(attemptKey(uid, questionId, answerHash));
      }
    };
    try {
      entry.commentEventId = await recordAnswer(run, {
        uid,
        owner: detail.owner,
        number: detail.number,
        answer: input.answer,
        expectedVersion: version,
      });
    } catch (error) {
      if (!(error instanceof AnswerFailedError)) throw error;
      logAnswerFailure("answer_failed", error);
      if (error.stage === "record" && error.code === "timeout") {
        // The write may have committed before the CLI stopped answering. The ledgered
        // attempt stays so a retry can prove the specific recorded comment and wake
        // only, never write twice. Refresh the board behind the client's draft.
        entry.outcome = "uncertain";
        invalidate();
        return uncertain();
      }
      dropEntry();
      if (error.stage === "record") {
        // A failed write may mean the question or version moved under the fresh read.
        // Re-read: still bound at the same version is a plain failure; anything else
        // (new question, moved status, bumped version) is the conflict path.
        let moved = false;
        try {
          const fresh = await loadDetail(uid);
          moved = !isBound(fresh, input.questionId, true) || fresh.version !== version;
        } catch {
          moved = false;
        }
        if (moved) {
          invalidate();
          return conflict();
        }
      }
      return json(502, { ok: false, error: "Could not send the answer. Try again." });
    }
    // Lock the wake to this attempt before any await: a concurrent POST or wake
    // call sees "waking" and can neither mint a second receipt nor send twice.
    entry.outcome = "waking";
    try {
      await wakeItemOwner(run, {
        owner: detail.owner,
        number: detail.number,
        answer: input.answer,
      });
    } catch (error) {
      if (!(error instanceof AnswerWakeError)) throw error;
      // Recorded by this attempt, but the wake mail failed: issue a wake receipt
      // bound to the ledger entry (its write-result comment event where known, else
      // the specific comment a fresh read establishes) and log only fixed codes.
      logAnswerFailure("answer_wake_failed", error);
      entry.outcome = "recorded_unwoken";
      let established: string | null = null;
      try {
        established = specificRecordedComment(
          await loadDetail(uid),
          input.questionId,
          input.answer,
        );
      } catch {
        established = null;
      }
      entry.commentEventId = entry.commentEventId ?? established;
      return recordedNotWoken(entry.commentEventId, detail.owner, detail.number);
    }
    entry.outcome = "woken";
    invalidate();
    return json(200, { ok: true, state: "answered" });
  };

  if (input.questionId === null) return attemptReal();
  const flightKey = attemptKey(uid, input.questionId, hashAnswer(input.answer));
  const existingFlight = answerFlights.get(flightKey);
  if (existingFlight) {
    await existingFlight.catch(() => undefined);
    return attemptReal();
  }
  const flight = attemptReal();
  answerFlights.set(flightKey, flight);
  try {
    return await flight;
  } finally {
    if (answerFlights.get(flightKey) === flight) answerFlights.delete(flightKey);
  }
}

/**
 * Handles POST /api/items/:uid/answers/wake behind the same guards as an answer:
 * the only authorised wake retry. It needs a live receipt issued by the answers
 * route for this exact recorded answer; the receipt is single-use, so a failed
 * delivery consumes it and the reply carries a fresh one. It can send the wake
 * mail and nothing else: no item write is reachable from this route.
 */
async function wakeCard(req: Request, uid: string): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const json = (status: number, body: AnswerResponse) => Response.json(body, { status, headers });
  const invalid = () => json(404, { ok: false, error: "That wake link is no longer valid." });
  if (hasForeignOrigin(req)) {
    return json(403, { ok: false, error: "This answer did not come from the board page." });
  }
  if (!isJsonRequest(req)) {
    return json(415, { ok: false, error: "Send the answer as JSON." });
  }
  const body: unknown = await req.json().catch(() => null);
  const receipt =
    isRecord(body) && typeof body.receipt === "string" && body.receipt.trim() !== ""
      ? body.receipt.trim()
      : null;
  if (receipt === null || receipt.length > 128) return invalid();
  const record = wakeReceipts.get(receipt);
  if (!record || record.expiresAt <= Date.now() || record.uid !== uid) {
    if (record && record.expiresAt <= Date.now()) wakeReceipts.delete(receipt);
    return invalid();
  }
  const entry = writeAttempts.get(attemptKey(record.uid, record.questionId, record.answerHash));
  if (entry?.outcome === "waking") {
    // A wake for this exact answer is already sending; consume nothing, send nothing.
    return json(409, { ok: false, error: "That answer is already sending." });
  }
  // Lock the attempt and consume the receipt synchronously, before any await: a
  // concurrent wake call or answer POST can neither mint a second live receipt
  // nor send a second mail while this delivery is in flight.
  wakeReceipts.delete(receipt);
  if (entry) entry.outcome = "waking";
  const invalidate = () => {
    invalidateReads();
    detailCache.delete(uid);
    detailInFlight.delete(uid);
  };
  try {
    await wakeItemOwner(run, {
      owner: record.owner,
      number: record.number,
      answer: record.answer,
    });
  } catch (error) {
    if (!(error instanceof AnswerWakeError)) throw error;
    if (entry) entry.outcome = "recorded_unwoken";
    logAnswerFailure("answer_wake_failed", error);
    const fresh = issueWakeReceipt({
      uid: record.uid,
      questionId: record.questionId,
      answerHash: record.answerHash,
      commentEventId: record.commentEventId,
      owner: record.owner,
      number: record.number,
      answer: record.answer,
    });
    invalidate();
    return json(200, { ok: true, state: "recorded_not_woken", receipt: fresh });
  }
  if (entry) entry.outcome = "woken";
  invalidate();
  return json(200, { ok: true, state: "answered" });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
    "/api/items/:uid/answers/wake": {
      POST: async (req: BunRequest<string>) => {
        if (!isLoopbackHost(req) || !isLoopbackRequest(req)) return forbidden();
        const uid = req.params.uid ?? "";
        if (!isValidUid(uid)) {
          const body: AnswerResponse = { ok: false, error: "That item id is not valid." };
          return Response.json(body, { status: 400, headers: { "cache-control": "no-store" } });
        }
        return wakeCard(req, uid);
      },
    },
  },
  fetch: (req) => (isLoopbackHost(req) ? new Response("Not found", { status: 404 }) : forbidden()),
});

console.log(`orca-board on ${server.url} (${FIXTURE ? `fixture ${FIXTURE}` : `CLI \`${CLI}\``})`);
