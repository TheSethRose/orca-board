import { readFile } from "node:fs/promises";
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
import {
  ATTACHMENT_FORM_FIELD,
  AttachmentFailedError,
  type AttachmentResponse,
  AttachmentValidationError,
  contentDisposition,
  inlineImageType,
  MAX_ATTACHMENT_BYTES,
  type ParsedAttachment,
  parseAttachmentUpload,
  resolveStoredAttachment,
  sanitizeFilename,
  storeAttachment,
} from "./attachment";
import {
  type BotMessage,
  type BotWorkList,
  type BotWorkRow,
  boardAnswerableQuestion,
  classifyWorkerState,
  collectLinkedDispatchIds,
  findOrphanWorkers,
  type Item,
  type ItemsResponse,
  type MessagesResponse,
  type OrphanReport,
  type PendingBoardChangeSummary,
  parseBotList,
  parseDependsOnLine,
  resolveDependencyChain,
  WORKER_STATE_LABELS,
  type WorkerSummary,
} from "./board";
import {
  BOARD_CHANGE_PENDING_TTL_MS,
  type BoardChangeResponse,
  BoardChangeValidationError,
  boardChangeFingerprint,
  boardChangeRecipient,
  buildBoardChangeWake,
  type CanonicalBoardChange,
  isPendingBoardChangeExpired,
  type PendingBoardChange,
  parseBoardChangeInput,
  publicPendingBoardChange,
  resolvePendingOnDetail,
  resolvePendingOnItem,
} from "./board-change";
import index from "./client/index.html";
import {
  type AutomationDetail,
  AutomationFetchError,
  AutomationNotFoundError,
  type AutomationResponse,
  fetchAutomationDetail,
  findAttachment,
  HistoryPageError,
  type HistoryPageQuery,
  type ItemDetail,
  type ItemDetailResponse,
  ItemNotFoundError,
  isValidUid,
  pageHistory,
  parseHistoryPageQuery,
  publicItemDetail,
  readAutomationFixture,
  readDetailFixture,
  withDependencyChain,
} from "./detail";
import { readFixture } from "./fixture";
import { fetchRecentMessages, MessagesFetchError, readMessagesFixture } from "./messages";
import {
  CreateFailedError,
  CreateUncertainError,
  createItemForBotWithUid,
  DEFAULT_BOT,
  isLoopbackAddress,
  listKnownBots,
  type NewCardInput,
  type NewCardResponse,
  NewCardValidationError,
  parseNewCardInput,
  readWakeUrl,
  resolveBotName,
  wakeBoardChange,
  wakeBot,
} from "./new-card";
import {
  CliError,
  fetchAllItems,
  fetchBotWorkList,
  fetchItemDetail,
  fetchWorkerProgress,
  READ_DEADLINE_MS,
  type ReadResult,
  spawnRunner,
} from "./orca";
import { fetchOwnAsset } from "./own-asset";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 4317);
const CLI = process.env.ORCA_CLI || process.env.ORCA_CLI_COMMAND || "orca";
const FIXTURE = process.env.ORCA_BOARD_FIXTURE && resolve(process.env.ORCA_BOARD_FIXTURE);
/** Fake details for fixture mode; defaults to item-detail.json next to the list fixture. */
const DETAIL_FIXTURE =
  FIXTURE &&
  resolve(process.env.ORCA_BOARD_DETAIL_FIXTURE || join(dirname(FIXTURE), "item-detail.json"));
/** Fake automations for fixture mode; defaults to automations.json next to the list fixture. */
const AUTOMATION_FIXTURE =
  FIXTURE &&
  resolve(process.env.ORCA_BOARD_AUTOMATION_FIXTURE || join(dirname(FIXTURE), "automations.json"));
/** Fake bot messages for fixture mode; defaults to messages.json next to the list fixture. */
const MESSAGES_FIXTURE =
  FIXTURE &&
  resolve(process.env.ORCA_BOARD_MESSAGE_FIXTURE || join(dirname(FIXTURE), "messages.json"));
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
/**
 * Files uploaded in fixture mode, keyed by `<uid> <attachmentId>`, kept in memory only:
 * nothing is ever written to a real item. They survive page reloads for the life of this
 * server process (loadDetail appends them to the item's history) and are lost on restart.
 */
const fixtureAttachments = new Map<string, { bytes: Uint8Array; filename: string; type: string }>();
let fixtureAttachmentSeq = 0;

/**
 * The fixture detail with this session's uploads appended as comment history entries.
 * Uploads stamp just past the detail's newest time, so they sort as the newest entries
 * whether or not the reply's fixture alignment shift applies.
 */
function withFixtureUploads(uid: string, detail: ItemDetail): ItemDetail {
  const prefix = `${uid} `;
  const uploaded = [...fixtureAttachments.entries()].filter(([key]) => key.startsWith(prefix));
  if (!uploaded.length) return detail;
  const newest = Math.max(detail.changedAt ?? 0, ...detail.history.map((entry) => entry.at));
  return {
    ...detail,
    history: [
      ...detail.history,
      ...uploaded.map(([key, kept], index) => {
        const attachmentId = key.slice(prefix.length);
        return {
          id: attachmentId.split("__")[0] ?? attachmentId,
          kind: "comment" as const,
          author: detail.owner,
          authorKind: "bot" as const,
          at: newest + 1000 * (index + 1),
          text: "",
          attachments: [
            {
              id: attachmentId,
              kind: kept.type.startsWith("image/") ? ("image" as const) : ("file" as const),
              name: kept.filename,
              type: kept.type,
              bytes: kept.bytes.length,
            },
          ],
        };
      }),
    ],
  };
}

/** Most progress reads one load cycle may make, newest running workers first. */
const WORKER_PROGRESS_LIMIT = 10;
/** How long one worker read may take before that read alone gives up. */
const WORKER_FETCH_TIMEOUT_MS = 5_000;

/**
 * Completed enrichment kept by dispatch id, so a note that landed after the base payload
 * was cached survives the short cache windows: the next real payload applies it
 * synchronously at parse time (below) instead of repainting without it until the next
 * worker read round-trip lands. Bounded by entry count, oldest first out.
 */
const retainedWorkers = new Map<string, WorkerSummary>();
const RETAINED_WORKER_LIMIT = 1_000;

/**
 * The latest completed orphan comparison, kept across cache windows like retained worker
 * enrichment: a fresh board body carries it at once, and the next in-flight comparison
 * replaces it. Null until the first comparison lands, so early bodies carry no `orphans`
 * key at all (not checked yet, never an all-clear).
 */
let retainedOrphanReport: OrphanReport | null = null;
/**
 * True while the newest board-load comparison is still running: bodies then
 * carry the retained report with `pending: true` and its last `comparedAt`, so
 * a worker matched by a newer card cannot linger looking current. Bumped per
 * comparison start so only the newest check owns the retained slot.
 */
let orphanCheckPending = false;
let orphanCompareSeq = 0;

function retainWorker(summary: WorkerSummary): void {
  if (!summary.dispatchId) return;
  retainedWorkers.delete(summary.dispatchId);
  retainedWorkers.set(summary.dispatchId, { ...summary });
  while (retainedWorkers.size > RETAINED_WORKER_LIMIT) {
    const oldest = retainedWorkers.keys().next().value;
    if (oldest === undefined) break;
    retainedWorkers.delete(oldest);
  }
}

/**
 * Applies retained enrichment onto freshly parsed summaries with matching dispatch ids.
 * Precedence: the fresh payload is authoritative for outcome fields (state, report,
 * reason, times from the newest row or a matching worker-show), so retained data fills
 * ONLY fields the fresh data does not carry: the progress note and its time, plus empty
 * agent, title, and PR. A retained snapshot can never mask a fresh outcome, erase a
 * fresh reason, or resurrect an older state over a newer one.
 */
function applyRetainedWorkers(groups: WorkerSummary[][]): void {
  for (const summary of groups.flat()) {
    if (!summary.dispatchId) continue;
    const kept = retainedWorkers.get(summary.dispatchId);
    if (!kept) continue;
    if (summary.note === null) summary.note = kept.note;
    if (summary.noteAt === null) summary.noteAt = kept.noteAt;
    if (summary.agent === null) summary.agent = kept.agent;
    if (summary.title === null) summary.title = kept.title;
    if (summary.pr === null) summary.pr = kept.pr;
  }
}

/** The one log format for worker reads: fixed stage and code only, never note or report text. */
function logWorkerFailure(stage: "list" | "progress", error: unknown) {
  const code = error instanceof CliError && error.code ? error.code : "unavailable";
  console.error(`[orca-board] worker_failed stage=${stage} code=${code}`);
}

/**
 * Fills worker summaries from read-only CLI reads, inside the existing load cycle and
 * caches: one work-list read per bot already being loaded, then a progress read only for
 * running workers (deduped by latest dispatch, capped). Work-list rows only fill empty
 * fields; link reports and reasons already on the summaries win, while a progress read
 * that shows the dispatch settled since the list read wins the state (and failure
 * reason). Any failure leaves the summaries as parsed. Callers run this without awaiting
 * it (paint-first): the base render uses what the item links already carry, and this
 * fills the same summary objects in place when it lands, so a slow or failed enrichment
 * never delays or breaks the base render. Fixture mode never reaches here: its worker
 * data rides the fixture links, with zero CLI calls. On the board load path the same
 * work-list reads also feed the orphan comparison (see `orphanCompare`), published as
 * the retained report the next board body carries; it never delays first paint either.
 */
async function enrichWorkerSummaries(
  groups: WorkerSummary[][],
  bots: string[],
  orphanCompare?: { linkedIds: Iterable<string>; incompleteBots?: readonly string[] },
): Promise<void> {
  const summaries = groups.flat();
  // The orphan comparison needs the work lists even when no card links a worker.
  if (!summaries.length && !orphanCompare) return;
  const compareSeq = orphanCompare ? ++orphanCompareSeq : 0;
  if (orphanCompare) orphanCheckPending = true;
  try {
    const workRows = new Map<string, BotWorkRow>();
    const lists = await Promise.allSettled(
      bots.map((bot) => fetchBotWorkList(run, bot, AbortSignal.timeout(WORKER_FETCH_TIMEOUT_MS))),
    );
    const perBot: BotWorkList[] = [];
    // Seeded with bots whose card read was partial this cycle: their cards may
    // miss a linked dispatch, so their coverage is incomplete before any
    // work-list result, exactly like a failed or partial work-list page below.
    const failedBots: string[] = [...(orphanCompare?.incompleteBots ?? [])];
    lists.forEach((list, index) => {
      const bot = bots[index] as string;
      if (list.status === "fulfilled") {
        perBot.push({ bot, rows: list.value.rows });
        for (const row of list.value.rows) workRows.set(row.dispatchId, row);
        if (list.value.partial) {
          failedBots.push(bot);
          console.error("[orca-board] worker_failed stage=list code=partial");
        }
      } else {
        failedBots.push(bot);
        logWorkerFailure("list", list.reason);
      }
    });
    // Same reads, second use: the board load path compares every fetched work list with
    // the dispatch ids the loaded items link. A failed page (failure or timeout above),
    // a partial card read, or a partial work-list reply marks the report incomplete,
    // which suppresses its count conclusion. The detail path passes no comparison, so
    // its single-bot read never publishes a global report. Only the newest check owns
    // the retained slot, and it stamps when it finished.
    if (orphanCompare && compareSeq === orphanCompareSeq) {
      retainedOrphanReport = {
        ...findOrphanWorkers(orphanCompare.linkedIds, perBot, failedBots),
        comparedAt: Date.now(),
      };
      orphanCheckPending = false;
    }
    for (const summary of summaries) {
      if (!summary.dispatchId) continue;
      const row = workRows.get(summary.dispatchId);
      if (!row) continue;
      summary.agent ??= row.agent;
      summary.title ??= row.title;
      summary.pr ??= row.pr;
    }
    const running = [
      ...new Map(
        summaries
          .filter((summary) => summary.state === "running" && summary.dispatchId !== null)
          .map((summary) => [summary.dispatchId as string, summary]),
      ).values(),
    ]
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
      .slice(0, WORKER_PROGRESS_LIMIT);
    const progresses = await Promise.allSettled(
      running.map((summary) =>
        fetchWorkerProgress(
          run,
          summary.dispatchId as string,
          AbortSignal.timeout(WORKER_FETCH_TIMEOUT_MS),
        ),
      ),
    );
    progresses.forEach((progress, index) => {
      const summary = running[index] as WorkerSummary;
      if (progress.status === "fulfilled") {
        const shown = progress.value;
        // Exact identity first: a reply naming any other dispatch (or none) writes
        // nothing at all, note and status alike.
        if (shown.dispatchId !== summary.dispatchId) return;
        if (shown.note !== null) summary.note = shown.note;
        if (shown.noteAt !== null) summary.noteAt = shown.noteAt;
        // A dispatch that settled since the list read shows its settled outcome, not
        // the stale running state the links carried.
        const settled = classifyWorkerState(shown.status);
        if (settled === "failed" || settled === "finished") {
          summary.state = settled;
          summary.stateLabel = WORKER_STATE_LABELS[settled];
          const reason = shown.lastFailure ?? shown.terminationReason;
          if (reason !== null) summary.reason = reason;
        }
      } else {
        logWorkerFailure("progress", progress.reason);
      }
    });
  } catch (error) {
    logWorkerFailure("list", error);
    if (orphanCompare && compareSeq === orphanCompareSeq) orphanCheckPending = false;
  }
  // Whatever landed is kept for the next payload, across cache windows.
  for (const summary of summaries) retainWorker(summary);
}

async function load(): Promise<ReadResult> {
  if (FIXTURE) {
    const base = await readFixture(await Bun.file(FIXTURE).text(), Date.now());
    const items = base.items.map((item) =>
      fixtureAnswered.has(item.id)
        ? { ...item, status: "in_progress" as const, questions: [] }
        : item,
    );
    return { ...base, items: [...items, ...fixtureCreated] };
  }
  const read = await fetchAllItems(run, { deadlineMs: READ_TIMEOUT_MS });
  const groups = read.items.map((item) => item.workers ?? []);
  // Retained enrichment from earlier cycles applies now, synchronously; the fresh
  // enrichment below then updates the same summaries in place when it lands.
  applyRetainedWorkers(groups);
  // Paint-first: serve the list read now; enrichment fills the same summary objects in
  // place when it lands, so the next poll shows it and this read never waits on it. The
  // comparison reads every bot the list read loaded (a bot with no items can still hold
  // a running worker), falling back to item owners for reads that list no bots.
  const bots = read.bots?.length ? read.bots : [...new Set(read.items.map((item) => item.owner))];
  void enrichWorkerSummaries(groups, bots, {
    linkedIds: collectLinkedDispatchIds(read.items),
    incompleteBots: read.partialBots ?? [],
  });
  return read;
}

/**
 * The bot names a fixture save may name: Chief, every owner in the fixture items, and every
 * owner of a card already made in this fixture session. Fixture mode never calls the CLI, so
 * this list comes from the fixture data alone.
 */
async function fixtureBotNames(): Promise<string[]> {
  if (!FIXTURE) return [DEFAULT_BOT];
  const base = await readFixture(await Bun.file(FIXTURE).text(), Date.now());
  const names = new Set<string>([DEFAULT_BOT]);
  for (const item of base.items) names.add(item.owner);
  for (const item of fixtureCreated) names.add(item.owner);
  return [...names];
}

function createFixtureItem(input: NewCardInput): { number: number; uid: string } {
  const number = 999 - fixtureCreated.length;
  const uid = `itm_new_${number}`;
  const changedAt = Date.now();
  fixtureCreated.push({
    id: uid,
    number,
    title: input.title,
    status: "planned",
    owner: input.bot,
    assignee: null,
    assigneeKind: null,
    doneMeans: input.doneMeans,
    description: input.details.trim() ? input.details : null,
    snoozedUntil: null,
    changedAt,
    createdAt: changedAt,
    closedAt: null,
    pr: null,
    questions: [],
    wait: null,
    workers: null,
  });
  fixtureCreatedDetails.set(uid, {
    id: uid,
    title: input.title,
    status: "planned",
    statusLabel: "Planned",
    number,
    owner: input.bot,
    assignee: null,
    changedAt,
    doneMeans: input.doneMeans,
    description: input.details.trim() ? input.details : null,
    dependencies: resolveDependencyChain(
      {
        id: uid,
        owner: input.bot,
        number,
        title: input.title,
        status: "planned",
        description: input.details.trim() ? input.details : null,
      },
      [],
      changedAt,
    ),
    questions: [],
    wait: null,
    workers: null,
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
  return { number, uid };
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

/**
 * Attaches the retained orphan report to a board body, once any comparison has
 * landed, with its pending state: while a newer comparison runs, the carried
 * report keeps its finished `comparedAt` and says a newer check is pending.
 */
function withRetainedOrphans(body: ItemsResponse): ItemsResponse {
  if (body.ok && retainedOrphanReport !== null)
    body.orphans = { ...retainedOrphanReport, pending: orphanCheckPending };
  return body;
}

/**
 * Board changes waiting for their owning bot, one per item, kept only in this
 * process. A restart forgets them: the card then shows no pending change, and
 * the bot may still apply one it was woken for. Records end on expiry, on a
 * board load showing the target state, or on a fresh detail read showing the
 * version advanced past the expected one (landed, or superseded). See
 * board-change.ts for the exact rules.
 */
const pendingBoardChanges = new Map<string, PendingBoardChange>();

function sweepPendingBoardChanges(now: number) {
  for (const [itemId, pending] of pendingBoardChanges) {
    if (isPendingBoardChangeExpired(pending, now)) pendingBoardChanges.delete(itemId);
  }
}

/**
 * Attaches the pending board changes to one board body, once any exist, and
 * clears every record this load settles: the loaded item at the target state
 * (with its list version past the expected one when the reply carried one)
 * means the change landed, so its record ends instead of lingering. With none
 * pending the body carries no key, exactly as bodies always did.
 */
function withPendingBoardChanges(body: ItemsResponse): ItemsResponse {
  sweepPendingBoardChanges(Date.now());
  if (!body.ok) return body;
  for (const item of body.items) {
    const pending = pendingBoardChanges.get(item.id);
    if (pending && resolvePendingOnItem(pending, item) === "applied") {
      pendingBoardChanges.delete(item.id);
    }
  }
  const pending: PendingBoardChangeSummary[] = [...pendingBoardChanges.values()].map(
    publicPendingBoardChange,
  );
  if (pending.length) body.pendingBoardChanges = pending;
  else delete body.pendingBoardChanges;
  return body;
}

async function items(): Promise<ItemsResponse> {
  if (cached && Date.now() - cached.at < CACHE_MS)
    return withPendingBoardChanges(withRetainedOrphans(cached.body));
  if (inFlight && inFlight.generation === readGeneration) return inFlight.promise;
  const generation = readGeneration;
  const holder: { promise?: Promise<ItemsResponse> } = {};
  const promise = load()
    .then(
      ({ items, warning }): ItemsResponse =>
        withPendingBoardChanges(
          withRetainedOrphans({
            ok: true,
            items,
            fetchedAt: Date.now(),
            ...(warning ? { warning } : {}),
          }),
        ),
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

/**
 * The card time from an already-cached list snapshot, or null when no snapshot exists yet.
 * Reading the snapshot never starts a list read: alignment alone is not worth one.
 */
function cachedCardChangedAt(uid: string): number | null {
  if (!cached?.body.ok) return null;
  return cached.body.items.find((item) => item.id === uid)?.changedAt ?? null;
}

/**
 * A fixture detail shifted to its card time from an already-cached list snapshot, applied
 * per reply so a detail first read cold still aligns once a board load exists. With no
 * snapshot the detail is served as-is; alignment alone never starts a list read.
 */
function alignedFixtureDetail(item: ItemDetail): ItemDetail {
  if (!FIXTURE || item.changedAt === null) return item;
  const cardAt = cachedCardChangedAt(item.id);
  if (cardAt === null) return item;
  const shift = cardAt - item.changedAt;
  if (shift === 0) return item;
  const shiftTime = (at: number | null) => (at === null ? null : at + shift);
  return {
    ...item,
    changedAt: cardAt,
    wait:
      item.wait === null
        ? null
        : {
            ...item.wait,
            startedAt: item.wait.startedAt === null ? null : item.wait.startedAt + shift,
            automations: item.wait.automations.map((automation) => ({
              ...automation,
              wakesAt: automation.wakesAt === null ? null : automation.wakesAt + shift,
            })),
          },
    // Synthetic fixture uploads carry real upload times, not fixture times: shifting
    // them by the fixture delta would bury the newest entry at the bottom of history.
    history: item.history.map((entry) => ({
      ...entry,
      at: entry.id.startsWith("e-fixture-") ? entry.at : entry.at + shift,
    })),
    workers:
      item.workers?.map((worker) => ({
        ...worker,
        startedAt: shiftTime(worker.startedAt),
        settledAt: shiftTime(worker.settledAt),
        noteAt: shiftTime(worker.noteAt),
      })) ?? null,
  };
}

async function loadDetail(uid: string): Promise<ItemDetail> {
  if (FIXTURE) {
    const made = fixtureCreatedDetails.get(uid);
    if (made) return withFixtureUploads(uid, made);
  }
  if (FIXTURE && DETAIL_FIXTURE) {
    // Served as-is here; alignedFixtureDetail shifts it per reply from a cached snapshot.
    const details = await Bun.file(DETAIL_FIXTURE).text();
    const detail = readDetailFixture(details, uid, null);
    const answered = fixtureAnswered.has(uid)
      ? { ...detail, status: "in_progress" as const, statusLabel: "In progress", questions: [] }
      : detail;
    return withFixtureUploads(uid, answered);
  }
  const detail = await fetchItemDetail(run, uid, { deadlineMs: TIMEOUT_MS });
  applyRetainedWorkers([detail.workers ?? []]);
  // Paint-first, like the board list: serve the detail as read; enrichment fills the
  // same summary objects in place when it lands.
  void enrichWorkerSummaries([detail.workers ?? []], [detail.owner]);
  return detail;
}

async function loadAutomation(id: string): Promise<AutomationDetail> {
  if (FIXTURE && AUTOMATION_FIXTURE) {
    return readAutomationFixture(await Bun.file(AUTOMATION_FIXTURE).text(), id);
  }
  return fetchAutomationDetail(run, id, { deadlineMs: TIMEOUT_MS });
}

async function loadMessagesList(): Promise<BotMessage[]> {
  if (FIXTURE && MESSAGES_FIXTURE) {
    return readMessagesFixture(await Bun.file(MESSAGES_FIXTURE).text(), Date.now());
  }
  return fetchRecentMessages(run, { deadlineMs: TIMEOUT_MS });
}

interface MessagesReply {
  status: number;
  body: MessagesResponse;
}

let messagesCached: { at: number; reply: MessagesReply } | null = null;
let messagesInFlight: Promise<MessagesReply> | null = null;

/**
 * Recent bot messages for GET /api/messages, sharing one CLI read inside the same 5-second
 * window as the items read. Any failure is a plain 502: the client sees one fixed sentence,
 * and the log carries only the fixed stage and code, never CLI text or message content.
 */
async function messagesReply(): Promise<MessagesReply> {
  if (messagesCached && Date.now() - messagesCached.at < CACHE_MS) return messagesCached.reply;
  if (messagesInFlight) return messagesInFlight;
  messagesInFlight = (async (): Promise<MessagesReply> => {
    try {
      const messages = await loadMessagesList();
      return { status: 200, body: { ok: true, messages, fetchedAt: Date.now() } };
    } catch (error) {
      if (error instanceof MessagesFetchError) {
        console.error(`[orca-board] messages_failed stage=${error.stage} code=${error.code}`);
      } else {
        console.error("[orca-board] messages_failed stage=unknown code=unavailable");
      }
      return {
        status: 502,
        body: { ok: false, error: "Could not load messages. Try again.", fetchedAt: Date.now() },
      };
    }
  })().then((reply) => {
    if (reply.body.ok) messagesCached = { at: Date.now(), reply };
    messagesInFlight = null;
    return reply;
  });
  return messagesInFlight;
}

interface AutomationReply {
  status: number;
  body: AutomationResponse;
}

/**
 * One automation's detail and recent runs for GET /api/automations/:id. A missing automation is
 * a 404 with code "not_found"; an existing one with no runs is still ok:true with an empty list.
 * Any other failure is a plain 502: the client sees one fixed sentence, and the log carries only
 * the fixed stage and code, never CLI text.
 */
async function automationReply(id: string): Promise<AutomationReply> {
  try {
    const detail = await loadAutomation(id);
    return { status: 200, body: { ok: true, detail } };
  } catch (error) {
    if (error instanceof AutomationNotFoundError) {
      return {
        status: 404,
        body: { ok: false, code: "not_found", error: "That automation is no longer available." },
      };
    }
    if (error instanceof AutomationFetchError) {
      console.error(`[orca-board] automation_failed stage=${error.stage} code=${error.code}`);
    } else {
      console.error("[orca-board] automation_failed stage=unknown code=unavailable");
    }
    return { status: 502, body: { ok: false, error: "Could not load the automation. Try again." } };
  }
}

interface DetailReply {
  status: number;
  body: ItemDetailResponse;
}

const detailCache = new Map<string, { at: number; reply: DetailReply }>();
const detailInFlight = new Map<string, Promise<DetailReply>>();

async function itemDetail(uid: string, query?: HistoryPageQuery): Promise<DetailReply> {
  const now = Date.now();
  for (const [key, entry] of detailCache) {
    if (now - entry.at >= DETAIL_CACHE_MS) detailCache.delete(key);
  }
  const hit = detailCache.get(uid);
  let reply = hit?.reply;
  if (!reply) {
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
        .then((cached) => {
          // Only the current in-flight read may fill the cache: an answer invalidates
          // mid-read by dropping the entry, and this older completion must not then
          // serve its pre-answer reply as fresh. The cached reply keeps the detail as
          // read; its chain is resolved fresh below on every reply.
          if (detailInFlight.get(uid) === pending) {
            detailCache.set(uid, { at: Date.now(), reply: cached });
            detailInFlight.delete(uid);
          }
          return cached;
        });
      detailInFlight.set(uid, pending);
    }
    reply = await pending;
  }
  if (!reply.body.ok) return reply;
  // Fixture times align per reply from a cached snapshot (never by starting a read), and
  // the chain is lazy and current: the detail's own description decides whether a list
  // read is needed at all, and a valid line resolves against the same shared list
  // snapshot the board serves, outside the detail cache above. A list failure keeps
  // the detail as read rather than failing the open.
  const aligned = alignedFixtureDetail(reply.body.item);
  let resolved = aligned;
  if (parseDependsOnLine(aligned.description).refs.length) {
    const list = await items();
    if (list.ok) resolved = withDependencyChain(aligned, list.items);
  }
  const item = publicItemDetail(resolved);
  if (!query?.paging) return { status: 200, body: { ok: true, item } };
  // One page of older history. The full detail stays cached above; the page is cut from the
  // public copy per reply, so a paged reply never changes what an unpaged reply serves, and
  // store paths stay stripped on every entry in the page.
  try {
    const page = pageHistory(item.history, query);
    return {
      status: 200,
      body: {
        ok: true,
        item: { ...item, history: page.entries },
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      },
    };
  } catch (error) {
    if (error instanceof HistoryPageError) {
      return { status: 400, body: { ok: false, error: error.message } };
    }
    throw error;
  }
}

/**
 * The one non-loopback name served: Seth's Tailscale name, reached through `tailscale serve`
 * on the https port below. The board still listens on loopback only; the serve proxy forwards
 * the Host and Origin headers of the https URL unchanged.
 */
const TAILSCALE_HOST = "seths-m3-pro.tail2921d0.ts.net";
const TAILSCALE_ORIGIN = `https://${TAILSCALE_HOST}:4317`;

/**
 * A browser save must come from this board's own origin. No Origin header (curl) is fine. On the
 * Tailscale Host forms the only accepted Origin is the exact https origin of the serve URL: its
 * page is https on port 4317 while the board itself is http, and an http Origin there is foreign.
 * A present but blank Origin is foreign on those Host forms. On loopback hosts a blank Origin
 * keeps the old treatment and counts as no Origin, as it always has.
 */
function hasForeignOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return false;
  const host = (req.headers.get("host") ?? "").toLowerCase();
  const value = origin.toLowerCase();
  if (host === TAILSCALE_HOST || host === `${TAILSCALE_HOST}:4317`) {
    return value !== TAILSCALE_ORIGIN;
  }
  if (origin === "") return false;
  return value !== `http://${host}`;
}

function isJsonRequest(req: Request): boolean {
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  return type.split(";")[0]?.trim() === "application/json";
}

interface NewCardOutcome {
  status: number;
  body: NewCardResponse;
}

/**
 * One keyed save attempt this process remembers: the saved fields it carries, the outcome
 * once it finishes, and when the memory ends. A retry with the same key and the same fields
 * gets the stored outcome back, with no second item and no second wake. A definite failure
 * (a refused bot or a failed CLI call that made nothing) is not remembered, so the same key
 * can try again. A saved card and an uncertain save are remembered: retrying either one
 * must never make a second item. The memory lives only in this process, for ten minutes.
 */
interface NewCardLedgerEntry {
  fingerprint: string;
  expiresAt: number;
  outcome?: NewCardOutcome;
  flight?: Promise<NewCardOutcome>;
}

const newCardLedger = new Map<string, NewCardLedgerEntry>();
const NEW_CARD_LEDGER_TTL_MS = 10 * 60_000;

function sweepNewCardLedger() {
  const now = Date.now();
  for (const [key, entry] of newCardLedger) {
    if (entry.expiresAt <= now) newCardLedger.delete(key);
  }
}

function newCardFingerprint(input: NewCardInput, fileDigests: readonly string[] = []): string {
  const fields = JSON.stringify([
    input.title,
    input.details,
    input.bot,
    input.doneMeans,
    fileDigests,
  ]);
  return new Bun.CryptoHasher("sha256").update(fields).digest("hex");
}

/**
 * One file entry of a multipart new-card save, in submission order: either parsed and
 * ready to store, or already failed with the plain wording its failure is reported in.
 * `digest` names the entry's bytes for the save fingerprint, so a retry under the same
 * key only repeats when it carries the identical files.
 */
interface NewCardUploadEntry {
  parsed: ParsedAttachment | null;
  failure: { filename: string; error: string } | null;
  digest: string;
}

/** The files one multipart save carries, in the order they were sent. */
interface NewCardUpload {
  entries: NewCardUploadEntry[];
}

/**
 * Stores every parsed file of one multipart save on its new item, in order, through the
 * same storage path a details upload uses. A failure on one file never stops the rest:
 * it is reported by name and the others still land. Files whose parse already failed
 * keep that failure. Without a uid no file can be stored, so each one fails by name.
 * In fixture mode the bytes stay in memory only, exactly like a details upload there.
 */
async function attachUploadFiles(
  upload: NewCardUpload,
  uid: string | null,
  owner: string,
): Promise<{ saved: number; failures: { filename: string; error: string }[] }> {
  let saved = 0;
  const failures: ({ filename: string; error: string } | null)[] = upload.entries.map(
    (entry) => entry.failure,
  );
  for (const [index, entry] of upload.entries.entries()) {
    if (entry.parsed === null) continue;
    const parsed = entry.parsed;
    if (uid === null) {
      logAttachmentFailure("record", "unavailable");
      failures[index] = {
        filename: parsed.filename,
        error: "Could not attach the file. Try again.",
      };
      continue;
    }
    if (FIXTURE) {
      fixtureAttachmentSeq++;
      const eventId = `e-fixture-${fixtureAttachmentSeq}`;
      fixtureAttachments.set(`${uid} ${eventId}__0`, {
        bytes: parsed.bytes,
        filename: parsed.filename,
        type: parsed.type,
      });
      saved++;
      continue;
    }
    try {
      await storeAttachment(run, { uid, owner, filename: parsed.filename, bytes: parsed.bytes });
      saved++;
    } catch (error) {
      if (error instanceof AttachmentFailedError) {
        logAttachmentFailure(error.stage, error.code, error.exitCode);
      } else {
        logAttachmentFailure("record", "unavailable");
      }
      failures[index] = {
        filename: parsed.filename,
        error: "Could not attach the file. Try again.",
      };
    }
  }
  return {
    saved,
    failures: failures.filter(
      (failure): failure is { filename: string; error: string } => failure !== null,
    ),
  };
}

/** The one log line for a failed save step: fixed stage and sanitized detail only. */
function logCreateFailure(error: unknown) {
  const failed = error instanceof CreateFailedError ? error : undefined;
  const where = failed?.stage
    ? ` (${failed.stage}${failed.exitCode !== undefined ? `, exit ${failed.exitCode}` : ""})`
    : "";
  console.error(
    `[orca-board] Could not create the new card item${where}.${failed?.detail ? ` ${failed.detail}` : ""}`,
  );
}

/**
 * Runs one save to its outcome, without writing the HTTP reply: checks a named bot against
 * the known bots, creates the item for that bot (or a fixture card in fixture mode), stores
 * any files the save carried on the new item, and only then tries the one wake to that bot,
 * so the wake run can already see the files. An unknown bot is refused before anything is
 * created, attached, or woken. In fixture mode no wake file is read and nothing is sent.
 * A missing or failing wake still counts as saved, and so does a file that fails to attach.
 */
async function executeCreateCard(
  input: NewCardInput,
  upload?: NewCardUpload,
): Promise<NewCardOutcome> {
  let recipient = input.bot;
  if (input.botExplicit) {
    let known: string[];
    try {
      known = FIXTURE ? await fixtureBotNames() : await listKnownBots(run, input);
    } catch (error) {
      logCreateFailure(error);
      return { status: 502, body: { ok: false, error: "Could not save the card. Try again." } };
    }
    const canonical = resolveBotName(known, input.bot);
    if (canonical === null) {
      return { status: 400, body: { ok: false, error: "That bot is not available." } };
    }
    recipient = canonical;
    input = { ...input, bot: canonical };
  }
  let created: { number: number; uid: string | null };
  try {
    created = FIXTURE ? createFixtureItem(input) : await createItemForBotWithUid(run, input);
  } catch (error) {
    if (error instanceof CreateUncertainError) {
      console.error(
        "[orca-board] The new card reply could not be read after a successful CLI exit.",
      );
      // The item may exist, so drop any pre-save list read exactly like a confirmed save.
      // No wake attempt here: the item number is unknown.
      invalidateReads();
      return {
        status: 502,
        body: {
          ok: false,
          error: "This card may already have been saved. Check the board before trying again.",
          code: "uncertain",
        },
      };
    }
    logCreateFailure(error);
    return { status: 502, body: { ok: false, error: "Could not save the card. Try again." } };
  }
  // The board refreshes right after a save, so never serve a pre-save read again,
  // not even one that is still in flight.
  invalidateReads();
  const { number, uid } = created;
  // Files land on the new item before the wake fires, so the run the wake starts can
  // see them. Each file is attempted in order and reported by name on failure; the
  // card saves either way.
  const attachments = upload ? await attachUploadFiles(upload, uid, recipient) : undefined;
  let woken = false;
  if (!FIXTURE) {
    const wakeUrl = await readWakeUrl(WAKE_URL_FILE);
    woken = wakeUrl
      ? await wakeBot({ url: wakeUrl, bot: recipient, number, title: input.title })
      : false;
  }
  return {
    status: 201,
    body: {
      ok: true,
      number,
      title: input.title,
      woken,
      bot: recipient,
      ...(attachments ? { attachments } : {}),
    },
  };
}

/**
 * Runs one save under its idempotency key: a save with no key runs fresh, as saves always
 * have. A keyed save joins any save already running under that key and, for ten minutes
 * after it finishes, repeats its stored outcome instead of making a second item, re-attaching
 * duplicate files, or sending a second wake. The stored outcome carries the attachment
 * result too, so a retry whose first reply was lost reads the same file failures back
 * without uploading anything again. The same key with different fields (or different
 * files) is refused. A definite failure is not remembered, so the same key can try again.
 */
async function runKeyedCreate(
  input: NewCardInput,
  fingerprint: string,
  execute: () => Promise<NewCardOutcome>,
): Promise<NewCardOutcome> {
  const key = input.idempotencyKey;
  if (key === null) return execute();
  sweepNewCardLedger();
  const existing = newCardLedger.get(key);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      return {
        status: 409,
        body: { ok: false, error: "That save key was already used for a different card." },
      };
    }
    if (existing.outcome) return existing.outcome;
    if (existing.flight) return existing.flight;
  }
  const entry: NewCardLedgerEntry = {
    fingerprint,
    expiresAt: Date.now() + NEW_CARD_LEDGER_TTL_MS,
  };
  newCardLedger.set(key, entry);
  const flight = (async (): Promise<NewCardOutcome> => {
    const outcome = await execute();
    const remembered =
      outcome.status === 201 || (outcome.body.ok === false && outcome.body.code === "uncertain");
    if (newCardLedger.get(key) === entry) {
      if (remembered) {
        entry.outcome = outcome;
        entry.flight = undefined;
        entry.expiresAt = Date.now() + NEW_CARD_LEDGER_TTL_MS;
      } else {
        newCardLedger.delete(key);
      }
    }
    return outcome;
  })();
  entry.flight = flight;
  return flight;
}

type MultipartCreate =
  | { ok: true; input: NewCardInput; upload: NewCardUpload }
  | { ok: false; status: number; error: string };

/**
 * Reads one multipart save: the text fields go through the same validation as the JSON
 * save, and each file entry is parsed on its own through the attachment upload parser, so
 * the per-file size cap, name cleaning, and type detection match a details upload. A file
 * that fails to parse is a named failure in the entries, never a refused save.
 */
async function parseNewCardMultipart(req: Request): Promise<MultipartCreate> {
  // A body past the total cap is refused before anything is created, with the total
  // limit named plainly. The form caps staged bytes below this total, so its saves
  // never reach here; a single file over the per-file limit is different: it parses
  // as a named failure inside a saved card, below.
  const declaredLength = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declaredLength) && declaredLength > NEW_CARD_UPLOAD_MAX_BYTES) {
    return {
      ok: false,
      status: 413,
      error: "The files together are too large. Attachments take up to 100 MB in total.",
    };
  }
  const bodyBytes = await readBoundedBody(req, NEW_CARD_UPLOAD_MAX_BYTES);
  if (bodyBytes === "too-large") {
    return {
      ok: false,
      status: 413,
      error: "The files together are too large. Attachments take up to 100 MB in total.",
    };
  }
  let form: FormData;
  try {
    if (bodyBytes === null) throw new Error("no body");
    const buffered = bodyBytes.buffer.slice(
      bodyBytes.byteOffset,
      bodyBytes.byteOffset + bodyBytes.byteLength,
    ) as ArrayBuffer;
    form = await new Request("http://127.0.0.1/", {
      method: "POST",
      headers: { "content-type": req.headers.get("content-type") ?? "" },
      body: buffered,
    }).formData();
  } catch {
    return { ok: false, status: 400, error: "Send the title and details as JSON." };
  }
  const fields: Record<string, unknown> = {};
  for (const name of ["title", "details", "bot", "doneMeans", "idempotencyKey"]) {
    const value = form.get(name);
    fields[name] = value === null ? undefined : value;
  }
  let input: NewCardInput;
  try {
    input = parseNewCardInput(fields);
  } catch (error) {
    const message =
      error instanceof NewCardValidationError
        ? error.message
        : "Send the title and details as JSON.";
    return { ok: false, status: 400, error: message };
  }
  const entries: NewCardUploadEntry[] = [];
  for (const entry of form.getAll(ATTACHMENT_FORM_FIELD)) {
    if (!(entry instanceof File)) {
      entries.push({
        parsed: null,
        failure: { filename: "attachment", error: "Attach a file first." },
        digest: JSON.stringify(["text", String(entry).slice(0, 64)]),
      });
      continue;
    }
    let digest = JSON.stringify([entry.name, entry.size, "unread"]);
    try {
      const bytes = new Uint8Array(await entry.arrayBuffer());
      digest = JSON.stringify([
        entry.name,
        entry.size,
        new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
      ]);
      const single = new FormData();
      single.append(ATTACHMENT_FORM_FIELD, entry);
      const parsed = await parseAttachmentUpload(single);
      entries.push({ parsed, failure: null, digest });
    } catch (error) {
      if (error instanceof AttachmentValidationError) {
        entries.push({
          parsed: null,
          failure: {
            filename: sanitizeFilename(entry.name, entry.type || null),
            error: error.message,
          },
          digest,
        });
      } else {
        entries.push({
          parsed: null,
          failure: {
            filename: sanitizeFilename(entry.name, entry.type || null),
            error: "Could not attach the file. Try again.",
          },
          digest,
        });
      }
    }
  }
  return { ok: true, input, upload: { entries } };
}

/**
 * Handles POST /api/items: rejects foreign origins and bodies that are neither JSON nor
 * multipart, validates the save fields, then creates the item for the chosen bot (Chief
 * when none is named). A JSON save wakes that bot once, as saves always have. A multipart
 * save (the new-card form with files staged) first stores each file on the new item and
 * only then wakes the bot once, reporting any failed file by name in the reply. A save
 * with an idempotency key joins any save already running under that key and, for ten
 * minutes after it finishes, repeats its outcome instead of making a second item,
 * re-attaching duplicate files, or sending a second wake. The same key with different
 * fields is refused. A save with no key runs fresh every time, as saves always have.
 */
async function createCard(req: Request): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const json = (status: number, body: NewCardResponse) => Response.json(body, { status, headers });
  const reply = (outcome: NewCardOutcome) => json(outcome.status, outcome.body);
  if (hasForeignOrigin(req)) {
    return json(403, { ok: false, error: "This save did not come from the board page." });
  }
  if (isJsonRequest(req)) {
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
    return reply(
      await runKeyedCreate(input, newCardFingerprint(input), () => executeCreateCard(input)),
    );
  }
  if (!isMultipartRequest(req)) {
    return json(415, { ok: false, error: "Send the save as JSON." });
  }
  const parsed = await parseNewCardMultipart(req);
  if (!parsed.ok) return json(parsed.status, { ok: false, error: parsed.error });
  const { input, upload } = parsed;
  const digests = upload.entries.map((entry) => entry.digest);
  return reply(
    await runKeyedCreate(input, newCardFingerprint(input, digests), () =>
      executeCreateCard(input, upload.entries.length ? upload : undefined),
    ),
  );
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

/** One wake-retry receipt: bound to one recorded answer and its ledger attempt. */
interface WakeReceipt {
  /** The ledger attempt this receipt was issued from; the wake sends only for it. */
  attemptId: string;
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
 * it by identity: the specific comment after the attempt's ask, followed by the
 * move out of Needs you, whose event id equals the id the attempt's own write
 * returned. Version equality is not proof — an independent same-text answer
 * starting from the same item version produces the same comment, transition, and
 * resulting version — so a timed-out attempt with no known event ID can never
 * correlate and stays uncertain.
 */
function exactRecordedComment(entry: WriteAttempt, detail: ItemDetail): string | null {
  if (entry.commentEventId === null) return null;
  const commentId = specificRecordedComment(detail, entry.questionId, entry.answer);
  return commentId !== null && commentId === entry.commentEventId ? commentId : null;
}

/** The live receipt already issued for this attempt, if one is still unexpired. */
function liveReceiptFor(entry: WriteAttempt): string | null {
  const now = Date.now();
  for (const [token, receipt] of wakeReceipts) {
    if (receipt.expiresAt <= now) {
      wakeReceipts.delete(token);
      continue;
    }
    if (receipt.attemptId === entry.id) return token;
  }
  return null;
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
 * Issues a fresh wake receipt for one ledger attempt, replacing any earlier
 * receipt for the same attempt or binding so only the newest retry link works.
 * The receipt never outlives its ledger entry: it carries the entry's expiry.
 */
function issueWakeReceipt(binding: WakeReceipt): string {
  const now = Date.now();
  for (const [token, receipt] of wakeReceipts) {
    if (
      receipt.expiresAt <= now ||
      receipt.attemptId === binding.attemptId ||
      (receipt.uid === binding.uid &&
        receipt.questionId === binding.questionId &&
        receipt.answerHash === binding.answerHash)
    ) {
      wakeReceipts.delete(token);
    }
  }
  const token = crypto.randomUUID();
  wakeReceipts.set(token, binding);
  return token;
}

const UNCERTAIN_MESSAGE =
  "This answer may already have been recorded. Check the board before trying again.";

/**
 * The pending question is bound to this submission only when the item is board-answerable
 * (exactly one single-selection question, bindable by id) and both ids are present and
 * equal. A complex item — several questions, a pick-several question, or no id to bind
 * to — never takes a board answer, so it is never moved by one.
 */
function isBound(detail: ItemDetail, questionId: string | null, requireVersion: boolean): boolean {
  const question = boardAnswerableQuestion(detail.questions);
  return (
    detail.status === "needs_you" &&
    question !== null &&
    questionId !== null &&
    questionId === question.id &&
    (!requireVersion || detail.version !== null)
  );
}

/**
 * Whether the item's current ask is a malformed declaration (a decision that arrived
 * without a usable prompt or shape, non-array decisions included). The current ask
 * decides routing: a malformed ask is known read-only, so it refuses plainly before
 * any history fallback can turn it uncertain or resolve partial links from an older
 * event. Asks whose declaration is genuinely gone or already answered carry no
 * malformed entry and keep the history fallback below.
 */
function hasMalformedAsk(detail: ItemDetail): boolean {
  return detail.questions.some((question) => question.malformed === true);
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
  // Issues a receipt bound to this ledger attempt (never from history alone),
  // expiring with the entry. Callers mint only for recorded-unwoken entries.
  const recordedNotWoken = (entry: WriteAttempt) => {
    const receipt = issueWakeReceipt({
      attemptId: entry.id,
      uid: entry.uid,
      questionId: entry.questionId,
      answerHash: entry.answerHash,
      commentEventId: entry.commentEventId,
      owner: entry.owner,
      number: entry.number,
      answer: entry.answer,
      expiresAt: entry.expiresAt,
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

  // Single-flight identical submissions: a concurrent duplicate awaits the flight
  // already running for this exact item, question, and answer and receives its
  // outcome unchanged (same state, same receipt string), with no rerun of the
  // write path and no second wake. Its next chance is a fresh POST afterwards.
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
      if (hasMalformedAsk(detail)) {
        // The current ask itself is malformed and read-only: refuse plainly,
        // before the ledger or history fallback can call it uncertain, mint a
        // receipt, or resolve partial links from the older ask event.
        return conflict();
      }
      const entry = ledgerEntry(uid, input.questionId, input.answer);
      if (entry?.outcome === "waking") {
        // The wake for this exact answer is already sending; mint nothing.
        return json(409, { ok: false, error: "That answer is already sending." });
      }
      if (entry?.outcome === "woken") {
        // This process recorded and already woke for this exact answer: already-sent,
        // with no new receipt and no second wake mail.
        invalidate();
        return json(200, { ok: true, state: "answered" });
      }
      if (entry?.outcome === "recorded_unwoken") {
        // Proven recorded by this attempt's completed write: hand back its existing
        // live receipt when one is still valid, else issue one from the entry.
        // No write and no wake happens on this route either way.
        const live = liveReceiptFor(entry);
        if (live !== null) {
          invalidate();
          return json(200, { ok: true, state: "recorded_not_woken", receipt: live });
        }
        return recordedNotWoken(entry);
      }
      if (entry?.outcome === "uncertain" && exactRecordedComment(entry, detail) !== null) {
        // The timed-out attempt's own exact write, proven by its known event ID:
        // promote the entry to recorded-unwoken first, then issue its receipt.
        // No write and no wake happens on this route either way.
        entry.outcome = "recorded_unwoken";
        return recordedNotWoken(entry);
      }
      if (entry?.outcome === "uncertain") {
        // A live unproven attempt stays uncertain directly, entry intact: no
        // write, no wake, no receipt, whatever the fresh history shows.
        invalidate();
        return uncertain();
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

    // Consult the ledger before the write branch: an uncertain entry for this
    // exact attempt whose outcome is unproven (no event-ID-verified recorded
    // comment) keeps its provenance — return uncertain with the existing entry
    // intact, no replacement entry, no second write, no wake, no receipt. A
    // proven exact match promotes the entry first, and only then issues.
    const prior = ledgerEntry(uid, input.questionId, input.answer);
    if (prior?.outcome === "uncertain") {
      if (exactRecordedComment(prior, detail) !== null) {
        prior.outcome = "recorded_unwoken";
        return recordedNotWoken(prior);
      }
      invalidate();
      return uncertain();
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
        // The write may have committed before the CLI stopped answering. Keep any
        // event ID the collected output provably carried, and keep the ledgered
        // attempt so a retry can prove its exact comment and wake only, never
        // write twice. Refresh the board behind the client's draft.
        if (error.commentEventId !== null) entry.commentEventId = error.commentEventId;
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
      return recordedNotWoken(entry);
    }
    entry.outcome = "woken";
    invalidate();
    return json(200, { ok: true, state: "answered" });
  };

  if (input.questionId === null) return attemptReal();
  const flightKey = attemptKey(uid, input.questionId, hashAnswer(input.answer));
  const existingFlight = answerFlights.get(flightKey) as Promise<FlightOutcome> | undefined;
  if (existingFlight) {
    const outcome = await existingFlight;
    return Response.json(outcome.body, { status: outcome.status, headers });
  }
  const flight: Promise<FlightOutcome> = attemptReal().then(async (response) => ({
    status: response.status,
    body: (await response.clone().json()) as AnswerResponse,
  }));
  answerFlights.set(flightKey, flight);
  try {
    const outcome = await flight;
    return Response.json(outcome.body, { status: outcome.status, headers });
  } finally {
    if (answerFlights.get(flightKey) === flight) answerFlights.delete(flightKey);
  }
}

interface FlightOutcome {
  status: number;
  body: AnswerResponse;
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
  // The receipt sends only against its live ledger entry: the exact attempt it
  // was issued from, still recorded-unwoken and matching on every bound field.
  // A gone, expired, superseded, or already-woken entry sends nothing.
  const entry = ledgerEntry(record.uid, record.questionId, record.answer);
  const exactEntry =
    entry !== null &&
    entry.id === record.attemptId &&
    entry.uid === record.uid &&
    entry.questionId === record.questionId &&
    entry.answerHash === record.answerHash &&
    (record.commentEventId === null || entry.commentEventId === record.commentEventId);
  if (
    !exactEntry ||
    entry?.outcome === "woken" ||
    entry?.outcome === "pending" ||
    entry?.outcome === "uncertain"
  ) {
    return invalid();
  }
  if (entry?.outcome === "waking") {
    // A wake for this exact answer is already sending; consume nothing, send nothing.
    return json(409, { ok: false, error: "That answer is already sending." });
  }
  // Lock the attempt and consume the receipt synchronously, before any await: a
  // concurrent wake call or answer POST can neither mint a second live receipt
  // nor send a second mail while this delivery is in flight.
  wakeReceipts.delete(receipt);
  const locked = entry as WriteAttempt;
  locked.outcome = "waking";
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
    locked.outcome = "recorded_unwoken";
    logAnswerFailure("answer_wake_failed", error);
    const fresh = issueWakeReceipt({
      attemptId: locked.id,
      uid: record.uid,
      questionId: record.questionId,
      answerHash: record.answerHash,
      commentEventId: record.commentEventId,
      owner: record.owner,
      number: record.number,
      answer: record.answer,
      expiresAt: locked.expiresAt,
    });
    invalidate();
    return json(200, { ok: true, state: "recorded_not_woken", receipt: fresh });
  }
  locked.outcome = "woken";
  invalidate();
  return json(200, { ok: true, state: "answered" });
}

/** The one log format for the board-change path: fixed stage and code only, never note, reason, or bot text. */
function logBoardChangeFailure(stage: string, code: string) {
  console.error(`[orca-board] board_change_failed stage=${stage} code=${code}`);
}

/**
 * The bot names a board change may target. Fixture mode reads them from the
 * fixture data alone, like a fixture save. Live mode lists the bots with the
 * same read-only CLI call a save uses for its bot check.
 */
async function boardChangeKnownBots(): Promise<string[]> {
  if (FIXTURE) return fixtureBotNames();
  const listed = await run(["bot", "list", "--json"]);
  if (listed.code !== 0) throw new CliError("The Orca CLI could not list the bots.", "exit");
  return parseBotList(listed.stdout);
}

/**
 * Handles POST /api/items/:uid/board-change behind the same guards as a save
 * and an answer: foreign origins and non-JSON bodies are refused before the
 * body is read. The item is re-read fresh (never from cache) and the request
 * is checked against that read: the version must be the current detail
 * version, the card must not already be in the target state, and no
 * different change may already be pending for it. An accepted change records
 * one pending entry and sends exactly one wake to the owning bot (Chief when
 * no owner resolves), then replies pending. It never writes the item itself
 * and never claims the change is applied. A retry of the same change while
 * pending, including after a lost reply, returns the same pending record
 * with no second wake. In fixture mode nothing is woken and no wake file is
 * read, exactly like a fixture save; the pending record still applies.
 */
async function boardChangeCard(req: Request, uid: string): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const json = (status: number, body: BoardChangeResponse) =>
    Response.json(body, { status, headers });
  if (hasForeignOrigin(req)) {
    return json(403, { ok: false, error: "This change did not come from the board page." });
  }
  if (!isJsonRequest(req)) {
    return json(415, { ok: false, error: "Send the change as JSON." });
  }
  let input: ReturnType<typeof parseBoardChangeInput>;
  try {
    input = parseBoardChangeInput(await req.json().catch(() => null));
  } catch (error) {
    const message =
      error instanceof BoardChangeValidationError ? error.message : "Send the change as JSON.";
    return json(400, { ok: false, error: message });
  }

  let detail: ItemDetail;
  try {
    detail = await loadDetail(uid);
  } catch (error) {
    if (error instanceof ItemNotFoundError) {
      return json(404, { ok: false, error: "That item is no longer on the board." });
    }
    logBoardChangeFailure("lookup", "unavailable");
    return json(502, { ok: false, error: "Could not load the card. Try again." });
  }
  if (detail.id !== uid) {
    return json(404, { ok: false, error: "That item is no longer on the board." });
  }
  const evidence = {
    currentVersion: detail.version,
    currentStatus: detail.status,
    currentOwner: detail.owner,
  };

  // A pending record settles first on this fresh read: landed or superseded
  // ends it, whatever this request then asks. An expired record ends too.
  const now = Date.now();
  sweepPendingBoardChanges(now);
  let pending = pendingBoardChanges.get(uid);
  if (pending && resolvePendingOnDetail(pending, detail) !== null) {
    pendingBoardChanges.delete(uid);
    pending = undefined;
  }

  let targetBot: string | null = input.bot;
  if (input.bot !== null) {
    let known: string[];
    try {
      known = await boardChangeKnownBots();
    } catch {
      logBoardChangeFailure("bot_list", "unavailable");
      return json(502, { ok: false, error: "Could not check that bot. Try again." });
    }
    const canonical = resolveBotName(known, input.bot);
    if (canonical === null) {
      return json(400, { ok: false, error: "That bot is not available." });
    }
    targetBot = canonical;
  }
  const change: CanonicalBoardChange = {
    itemId: uid,
    expectedVersion: input.expectedVersion,
    status: input.status,
    bot: targetBot,
    note: input.note,
    reason: input.reason,
  };
  const fingerprint = boardChangeFingerprint(change);

  if (pending && pending.fingerprint === fingerprint) {
    // The same change again, retry after a lost reply included: the same
    // pending record back, and no second wake.
    return json(202, {
      ok: true,
      state: "pending",
      pending: publicPendingBoardChange(pending),
      ...evidence,
    });
  }
  if (pending) {
    return json(409, {
      ok: false,
      error: "That card already has a change waiting. Wait for it to land or expire.",
      code: "pending_conflict",
      pending: publicPendingBoardChange(pending),
      ...evidence,
    });
  }
  if (
    (change.status !== null && detail.status === change.status) ||
    (targetBot !== null && detail.owner === targetBot)
  ) {
    return json(409, {
      ok: false,
      error:
        change.status !== null
          ? "That card is already in that status."
          : "That card already belongs to that bot.",
      code: "already_in_target",
      ...evidence,
    });
  }
  if (detail.version === null) {
    return json(409, {
      ok: false,
      error: "Could not read the card version. Refresh the board and try again.",
      code: "version_unknown",
      ...evidence,
    });
  }
  if (detail.version !== input.expectedVersion) {
    return json(409, {
      ok: false,
      error: "That card changed since you saw it. Refresh the board and try again.",
      code: "version_conflict",
      ...evidence,
    });
  }

  const { routedTo, fallbackToChief } = boardChangeRecipient(detail.owner);
  const requestedAt = Date.now();
  const record: PendingBoardChange = {
    itemId: uid,
    number: detail.number,
    title: detail.title,
    owner: detail.owner,
    routedTo,
    fallbackToChief,
    expectedVersion: input.expectedVersion,
    targetStatus: change.status,
    targetBot,
    note: change.note,
    reason: change.reason,
    state: "pending",
    requestedAt,
    expiresAt: requestedAt + BOARD_CHANGE_PENDING_TTL_MS,
    woken: false,
    fingerprint,
  };
  // Recorded before the wake sends, so a duplicate arriving while the wake
  // is in flight finds this record and sends nothing more.
  pendingBoardChanges.set(uid, record);
  if (!FIXTURE) {
    // Read fresh on every accepted change, like a save. A missing wake file
    // or a failed wake POST still leaves the change pending and unapplied,
    // with `woken:false`: the same fallback a saved card gets.
    const wakeUrl = await readWakeUrl(WAKE_URL_FILE);
    record.woken = wakeUrl
      ? await wakeBoardChange({ url: wakeUrl, payload: buildBoardChangeWake(record) })
      : false;
  }
  return json(202, {
    ok: true,
    state: "pending",
    pending: publicPendingBoardChange(record),
    ...evidence,
  });
}

/** A browser upload must be multipart form data. Checked before the body is read. */
function isMultipartRequest(req: Request): boolean {
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  return type.split(";")[0]?.trim() === "multipart/form-data";
}

/** The one log format for the attachment path: fixed stage and code only, never file content. */
function logAttachmentFailure(stage: string, code: string, exitCode?: number) {
  const exit = exitCode !== undefined ? ` exit=${exitCode}` : "";
  console.error(`[orca-board] attachment_failed stage=${stage} code=${code}${exit}`);
}

/**
 * Multipart bodies carry the file plus a little framing; anything past this cannot fit the
 * cap. This allowance bounds buffered bytes: a streamed body is cut off as soon as the
 * running total passes the cap plus this overhead, before any parsing happens.
 */
const UPLOAD_BODY_SLACK_BYTES = 1024 * 1024;

/**
 * The most one multipart save body may carry: 105,906,176 bytes (ten 10 MiB files plus
 * 1 MiB of framing slack). A details upload sends one file per request, so its own cap
 * bounds it; this save sends every file in one body, so the body needs its own bound
 * before parsing, all read under a streamed cap. A larger body is refused unread with
 * the total limit named, before any card is created. The form mirrors this total at
 * staging time (NEW_CARD_BODY_LIMIT_BYTES in src/client/new-card.ts budgets each
 * staged file bytes plus its multipart framing, with a reserve for the text
 * fields), so form saves never reach the refusal.
 */
const NEW_CARD_UPLOAD_MAX_BYTES = MAX_ATTACHMENT_BYTES * 10 + UPLOAD_BODY_SLACK_BYTES;

/**
 * Reads a request body under a hard streamed cap. Returns the buffered bytes, "too-large"
 * the moment the running total passes `cap` (the stream is canceled, nothing more is
 * buffered), or null when the request carries no body stream. A chunked body with no
 * declared length hits the same cap during streaming, never after whole buffering.
 */
async function readBoundedBody(
  req: Request,
  cap: number,
): Promise<Uint8Array | "too-large" | null> {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return "too-large";
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/**
 * Handles POST /api/items/:uid/attachments with the same guards as an answer, except the body
 * is multipart form data instead of JSON: foreign origins and non-multipart bodies are rejected
 * before the body is read, and an over-cap declared length is refused unread. The item is
 * re-read fresh and must exist in served data. Storage runs through the CLI as the owning bot's
 * home chat (or stays in memory in fixture mode) and drops every cached read of the item.
 */
async function attachCard(req: Request, uid: string): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const json = (status: number, body: AttachmentResponse) =>
    Response.json(body, { status, headers });
  if (hasForeignOrigin(req)) {
    return json(403, { ok: false, error: "This upload did not come from the board page." });
  }
  if (!isMultipartRequest(req)) {
    return json(415, { ok: false, error: "Send the attachment as multipart form data." });
  }
  const declaredLength = Number(req.headers.get("content-length") ?? NaN);
  if (
    Number.isFinite(declaredLength) &&
    declaredLength > MAX_ATTACHMENT_BYTES + UPLOAD_BODY_SLACK_BYTES
  ) {
    return json(413, {
      ok: false,
      error: "That file is too large. Attachments take up to 10 MB.",
    });
  }
  const bodyBytes = await readBoundedBody(req, MAX_ATTACHMENT_BYTES + UPLOAD_BODY_SLACK_BYTES);
  if (bodyBytes === "too-large") {
    return json(413, {
      ok: false,
      error: "That file is too large. Attachments take up to 10 MB.",
    });
  }
  let upload: Awaited<ReturnType<typeof parseAttachmentUpload>>;
  try {
    if (bodyBytes === null) throw new Error("no body");
    const buffered = bodyBytes.buffer.slice(
      bodyBytes.byteOffset,
      bodyBytes.byteOffset + bodyBytes.byteLength,
    ) as ArrayBuffer;
    const form = await new Request("http://127.0.0.1/", {
      method: "POST",
      headers: { "content-type": req.headers.get("content-type") ?? "" },
      body: buffered,
    }).formData();
    upload = await parseAttachmentUpload(form);
  } catch (error) {
    if (error instanceof AttachmentValidationError) {
      return json(error.status, { ok: false, error: error.message });
    }
    return json(400, { ok: false, error: "Send the attachment as multipart form data." });
  }
  let detail: ItemDetail;
  try {
    detail = await loadDetail(uid);
  } catch (error) {
    if (error instanceof ItemNotFoundError) {
      return json(404, { ok: false, error: "That item is no longer on the board." });
    }
    logAttachmentFailure("lookup", "unavailable");
    return json(502, { ok: false, error: "Could not attach the file. Try again." });
  }
  const invalidate = () => {
    invalidateReads();
    detailCache.delete(uid);
    detailInFlight.delete(uid);
  };
  if (FIXTURE) {
    // Fixture mode keeps the bytes in memory only: no CLI call, no real comment.
    fixtureAttachmentSeq++;
    const eventId = `e-fixture-${fixtureAttachmentSeq}`;
    const attachmentId = `${eventId}__0`;
    fixtureAttachments.set(`${uid} ${attachmentId}`, {
      bytes: upload.bytes,
      filename: upload.filename,
      type: upload.type,
    });
    invalidate();
    return json(201, {
      ok: true,
      eventId,
      attachmentId,
      filename: upload.filename,
      type: upload.type,
      size: upload.bytes.length,
    });
  }
  let eventId: string | null;
  try {
    eventId = await storeAttachment(run, {
      uid,
      owner: detail.owner,
      filename: upload.filename,
      bytes: upload.bytes,
    });
  } catch (error) {
    if (!(error instanceof AttachmentFailedError)) throw error;
    logAttachmentFailure(error.stage, error.code, error.exitCode);
    return json(502, { ok: false, error: "Could not attach the file. Try again." });
  }
  invalidate();
  return json(201, {
    ok: true,
    eventId,
    attachmentId: eventId === null ? null : `${eventId}__0`,
    filename: upload.filename,
    type: upload.type,
    size: upload.bytes.length,
  });
}

/** Made-up bytes for fixture attachments named in fixture detail data. */
const FIXTURE_PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);
const FIXTURE_FILE_BYTES = new TextEncoder().encode("Fixture attachment contents.\n");

/** Only ids in the `<event id>__<index>` shape detail replies carry can resolve. */
const ATTACHMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Handles GET /api/items/:uid/attachments/:attachmentId: serves the bytes of one attachment
 * resolved from a fresh read of this item (structured image metadata first, then text file
 * references), verified against the real host store root, never a client-supplied path.
 * Only sniffed raster images display inline; everything else downloads. In fixture mode
 * the bytes are the in-memory upload or made-up fixture bytes, with no CLI call or disk read.
 */
async function readAttachment(uid: string, attachmentId: string): Promise<Response> {
  // One header set for every response this endpoint returns, errors included: nosniff
  // is always present exactly once.
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  const fail = (status: number, error: string) =>
    Response.json({ ok: false, error }, { status, headers });
  if (!ATTACHMENT_ID.test(attachmentId)) {
    return fail(404, "That attachment is no longer on the item.");
  }
  let detail: ItemDetail;
  try {
    detail = await loadDetail(uid);
  } catch (error) {
    if (error instanceof ItemNotFoundError) {
      return fail(404, "That item is no longer on the board.");
    }
    logAttachmentFailure("lookup", "unavailable");
    return fail(502, "Could not load the attachment. Try again.");
  }
  let bytes: Uint8Array;
  let filename: string;
  if (FIXTURE) {
    // An upload made in this fixture session lives only in memory; the static fixture
    // detail never gains it, so the store is checked before the detail's own attachments.
    const kept = fixtureAttachments.get(`${uid} ${attachmentId}`);
    if (kept) {
      bytes = kept.bytes;
      filename = kept.filename;
    } else {
      const found = findAttachment(detail, attachmentId);
      if (!found) return fail(404, "That attachment is no longer on the item.");
      bytes = found.kind === "image" ? FIXTURE_PNG_BYTES : FIXTURE_FILE_BYTES;
      filename = found.name;
    }
  } else {
    const found = findAttachment(detail, attachmentId);
    if (!found) return fail(404, "That attachment is no longer on the item.");
    // The detail names a candidate path; only a committed file verified inside the real
    // host store root (realpath containment, not the candidate string) may serve bytes.
    // Anything else reads as no attachment at all, with nothing served.
    const resolved = found.path ? await resolveStoredAttachment(found.path) : null;
    if (resolved === null) {
      logAttachmentFailure("read", "unavailable");
      return fail(404, "That attachment is no longer on the item.");
    }
    try {
      bytes = new Uint8Array(await readFile(resolved));
    } catch {
      logAttachmentFailure("read", "unavailable");
      return fail(502, "Could not load the attachment. Try again.");
    }
    filename = found.name;
  }
  // Only allowlisted raster images sniffed from the bytes themselves may display inline
  // from this origin. Everything else (HTML and SVG included) downloads as octet-stream,
  // so an uploaded file can never run script in the board's origin.
  const inlineType = inlineImageType(bytes);
  const body = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return new Response(body, {
    status: 200,
    headers: {
      ...headers,
      "content-type": inlineType ?? "application/octet-stream",
      "content-disposition": contentDisposition(filename, inlineType !== null),
    },
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Blocks DNS rebinding: a page on another site can point its own hostname at 127.0.0.1, but the
 * browser still sends that hostname in the Host header, so only these exact names are served.
 * Loopback names carry the listening port, as before. The Tailscale name is exact too, with no
 * port or with the serve port 4317, and no other port: the public port never follows PORT.
 * The lookup is a whole-value match on the lowercased header, so lookalike names never match.
 */
const ALLOWED_HOSTS = new Set([
  ...["127.0.0.1", "localhost", "[::1]"].flatMap((name) =>
    PORT === 80 ? [name, `${name}:${PORT}`] : [`${name}:${PORT}`],
  ),
  TAILSCALE_HOST,
  `${TAILSCALE_HOST}:4317`,
]);

function isAllowedHost(req: Request): boolean {
  return ALLOWED_HOSTS.has((req.headers.get("host") ?? "").toLowerCase());
}

/** The peer address itself must be loopback too, not only the Host header. */
function isLoopbackRequest(req: Request): boolean {
  return isLoopbackAddress(server.requestIP(req)?.address);
}

const forbidden = () => new Response("Forbidden host", { status: 403 });

/**
 * Bun serves HTML imports only as static routes, which skip any check. So the page lives at a
 * random path no one can guess, and "/" fetches it after the Host check in development. The
 * bundled assets are static routes too, so they skip the check as well: "/" rewrites their URLs
 * to the guarded /_board_asset route below. In a production build the bundle route is omitted
 * instead, so asset requests reach the fetch fallback, which serves the manifest files there
 * after the same Host check. The manifest lists the built files; development has none.
 */
const PAGE_PATH = `/_page-${crypto.randomUUID()}`;
const ASSET_FILES = new Map<string, NonNullable<typeof index.files>[number]>(
  (index.files ?? [])
    .filter((file) => file.loader === "js" || file.loader === "css")
    .map((file) => [`/${file.path.replace(/^\.\//, "")}`, file] as const),
);
const HTML_ENTRY = index.files?.find((file) => file.loader === "html");

/** Points the script and style URLs in the page at the guarded asset route. */
function withGuardedAssetUrls(html: string): string {
  return html.replace(/(src|href)="([^"]+\.(?:js|css))"/g, (_match, attr: string, url: string) => {
    const path = new URL(url, "http://x/").pathname;
    return `${attr}="/_board_asset${path}"`;
  });
}

const server: ReturnType<typeof Bun.serve> = Bun.serve({
  hostname: HOST,
  port: PORT,
  // A full read can chain several CLI calls; keep the request open as long as Bun allows.
  idleTimeout: 255,
  development: !PRODUCTION,
  routes: {
    ...(index.files ? {} : { [PAGE_PATH]: index }),
    "/": async (req) => {
      if (!isAllowedHost(req)) return forbidden();
      if (HTML_ENTRY) {
        const html = await Bun.file(join(process.cwd(), HTML_ENTRY.path)).text();
        return new Response(withGuardedAssetUrls(html), {
          headers: { "content-type": HTML_ENTRY.headers["content-type"] },
        });
      }
      const page = await fetch(new URL(PAGE_PATH, server.url));
      const headers = new Headers(page.headers);
      headers.delete("content-length");
      return new Response(withGuardedAssetUrls(await page.text()), {
        status: page.status,
        headers,
      });
    },
    // Production assets come from the manifest files on disk, never from a fetched URL.
    // Development assets are fetched only from this server's own emitted /_bun paths, with
    // redirects refused rather than followed.
    "/_board_asset/*": async (req) => {
      if (!isAllowedHost(req)) return forbidden();
      const path = new URL(req.url).pathname;
      const original = path.slice("/_board_asset".length);
      if (
        (req.method !== "GET" && req.method !== "HEAD") ||
        !(original.endsWith(".js") || original.endsWith(".css"))
      ) {
        return new Response("Not found", { status: 404 });
      }
      const file = ASSET_FILES.get(original);
      if (file) {
        return new Response(Bun.file(join(process.cwd(), file.path)), { headers: file.headers });
      }
      if (HTML_ENTRY) return new Response("Not found", { status: 404 });
      const isDevAsset =
        original.startsWith("/_bun/") &&
        !original.includes("%") &&
        !original.includes("\\") &&
        !original.includes("..");
      if (!isDevAsset) return new Response("Not found", { status: 404 });
      const target = new URL(original, server.url);
      try {
        const asset = await fetchOwnAsset(target);
        if (new URL(asset.url).origin !== target.origin) {
          return new Response("Not found", { status: 404 });
        }
        return new Response(asset.body, asset);
      } catch {
        return new Response("Not found", { status: 404 });
      }
    },
    "/api/items": {
      GET: async (req) => {
        if (!isAllowedHost(req)) return forbidden();
        const body = await items();
        return Response.json(body, {
          status: body.ok ? 200 : 502,
          headers: { "cache-control": "no-store" },
        });
      },
      POST: async (req) => {
        if (!isAllowedHost(req) || !isLoopbackRequest(req)) return forbidden();
        return createCard(req);
      },
    },
    "/api/items/:uid": {
      // The computed page route widens every route's params to a string record.
      GET: async (req: BunRequest<string>) => {
        if (!isAllowedHost(req)) return forbidden();
        const headers = { "cache-control": "no-store" };
        const uid = req.params.uid ?? "";
        if (!isValidUid(uid)) {
          const body: ItemDetailResponse = { ok: false, error: "That item id is not valid." };
          return Response.json(body, { status: 400, headers });
        }
        let query: HistoryPageQuery;
        try {
          query = parseHistoryPageQuery(new URL(req.url, "http://127.0.0.1").searchParams);
        } catch (error) {
          if (!(error instanceof HistoryPageError)) throw error;
          const body: ItemDetailResponse = { ok: false, error: error.message };
          return Response.json(body, { status: 400, headers });
        }
        const { status, body } = await itemDetail(uid, query);
        return Response.json(body, { status, headers });
      },
    },
    "/api/automations/:id": {
      GET: async (req: BunRequest<string>) => {
        if (!isAllowedHost(req)) return forbidden();
        const headers = { "cache-control": "no-store" };
        const id = req.params.id ?? "";
        if (!isValidUid(id)) {
          const body: AutomationResponse = { ok: false, error: "That automation id is not valid." };
          return Response.json(body, { status: 400, headers });
        }
        const { status, body } = await automationReply(id);
        return Response.json(body, { status, headers });
      },
      // Bun would otherwise dispatch HEAD to the GET handler and run the CLI calls.
      // Headers only here: a HEAD must stay cheap and make no CLI calls.
      HEAD: async (req: BunRequest<string>) => {
        if (!isAllowedHost(req)) return forbidden();
        return new Response(null, { headers: { "cache-control": "no-store" } });
      },
    },
    "/api/messages": {
      GET: async (req) => {
        if (!isAllowedHost(req)) return forbidden();
        const { status, body } = await messagesReply();
        return Response.json(body, { status, headers: { "cache-control": "no-store" } });
      },
      // Same HEAD rule as automations: headers only, no CLI calls.
      HEAD: async (req) => {
        if (!isAllowedHost(req)) return forbidden();
        return new Response(null, { headers: { "cache-control": "no-store" } });
      },
    },
    "/api/items/:uid/answers": {
      POST: async (req: BunRequest<string>) => {
        if (!isAllowedHost(req) || !isLoopbackRequest(req)) return forbidden();
        const uid = req.params.uid ?? "";
        if (!isValidUid(uid)) {
          const body: AnswerResponse = { ok: false, error: "That item id is not valid." };
          return Response.json(body, { status: 400, headers: { "cache-control": "no-store" } });
        }
        return answerCard(req, uid);
      },
    },
    "/api/items/:uid/board-change": {
      POST: async (req: BunRequest<string>) => {
        if (!isAllowedHost(req) || !isLoopbackRequest(req)) return forbidden();
        const uid = req.params.uid ?? "";
        if (!isValidUid(uid)) {
          const body: BoardChangeResponse = { ok: false, error: "That item id is not valid." };
          return Response.json(body, { status: 400, headers: { "cache-control": "no-store" } });
        }
        return boardChangeCard(req, uid);
      },
    },
    "/api/items/:uid/attachments": {
      POST: async (req: BunRequest<string>) => {
        if (!isAllowedHost(req) || !isLoopbackRequest(req)) return forbidden();
        const uid = req.params.uid ?? "";
        if (!isValidUid(uid)) {
          const body: AttachmentResponse = { ok: false, error: "That item id is not valid." };
          return Response.json(body, { status: 400, headers: { "cache-control": "no-store" } });
        }
        return attachCard(req, uid);
      },
    },
    "/api/items/:uid/attachments/:attachmentId": {
      GET: async (req: BunRequest<string>) => {
        if (!isAllowedHost(req) || !isLoopbackRequest(req)) return forbidden();
        const uid = req.params.uid ?? "";
        if (!isValidUid(uid)) {
          const body: AttachmentResponse = { ok: false, error: "That item id is not valid." };
          return Response.json(body, { status: 400, headers: { "cache-control": "no-store" } });
        }
        const attachmentId = req.params.attachmentId ?? "";
        return readAttachment(uid, attachmentId);
      },
    },
    "/api/items/:uid/answers/wake": {
      POST: async (req: BunRequest<string>) => {
        if (!isAllowedHost(req) || !isLoopbackRequest(req)) return forbidden();
        const uid = req.params.uid ?? "";
        if (!isValidUid(uid)) {
          const body: AnswerResponse = { ok: false, error: "That item id is not valid." };
          return Response.json(body, { status: 400, headers: { "cache-control": "no-store" } });
        }
        return wakeCard(req, uid);
      },
    },
  },
  fetch: (req) => {
    if (!isAllowedHost(req)) return forbidden();
    const file = ASSET_FILES.get(new URL(req.url).pathname);
    if (!file || (req.method !== "GET" && req.method !== "HEAD")) {
      return new Response("Not found", { status: 404 });
    }
    return new Response(Bun.file(join(process.cwd(), file.path)), { headers: file.headers });
  },
});

console.log(`orca-board on ${server.url} (${FIXTURE ? `fixture ${FIXTURE}` : `CLI \`${CLI}\``})`);
