export type Status = "needs_you" | "in_progress" | "waiting" | "planned" | "done" | "canceled";

export interface Item {
  id: string;
  /** The owning bot's own number for the item, or null when the CLI gives none. Numbers repeat across bots. */
  number: number | null;
  title: string;
  status: Status;
  owner: string;
  /** Set only when someone other than the owner holds the item. */
  assignee: string | null;
  /**
   * Who holds the item: "owner" when it is assigned to you, "bot" when a bot
   * holds it, or null when nobody other than the owner holds it. The display
   * name in `assignee` alone cannot tell these apart, so counts that mean
   * "assigned to you" must read this, never the name.
   */
  assigneeKind: "owner" | "bot" | null;
  doneMeans: string | null;
  /** The item description as the list reply carries it, or null when it carries none. Dependencies are read from this text. */
  description: string | null;
  /** When the item stops being snoozed, or null when the list reply carries no snooze. No snooze means unsnoozed. */
  snoozedUntil: number | null;
  changedAt: number;
  /**
   * Genuine last activity from the list reply (`lastActivityAt`, then `updatedAt`), or
   * null when the reply carries neither. Kept apart from `changedAt`, whose
   * creation-time fallback only fills the time a card shows: a card made long ago is
   * not thereby shown to have been active since. Absent only on items built without
   * a load, which carry no genuine activity evidence at all.
   */
  lastActivityAt?: number | null;
  /** The newest event's id, present only when the list reply carries one. */
  lastEventId?: string | null;
  /** The newest event by someone other than the owner, present only when the list reply carries one. */
  othersLastEventId?: string | null;
  /** When the item was created, or 0 when the CLI gives no usable time. Kept apart from changedAt so oldest-first order means oldest created. */
  createdAt: number;
  /** When the item was closed (moved to Done or Canceled), or null when the CLI gives no time. */
  closedAt: number | null;
  /**
   * The first linked pull request, with the state word the list reply carries for it
   * (`open`, `draft`, `merged`, `closed`, as sent) when it carries one. The state key
   * is absent when the reply carries none, so older shapes keep reading as stateless.
   */
  pr: { number: number; url: string; state?: string | null } | null;
  /**
   * Every distinct pull request linked on the item, one entry per PR URL in
   * first-mention order carrying the latest mention's state, present only when the
   * reply carries at least one. `pr` above stays the first mention for the card
   * link; checks that ask whether any linked PR is still open must read this list,
   * not `pr`, so a reopened PR counts at its latest state however often the reply
   * mentions it.
   */
  prs?: { number: number; url: string; state?: string | null }[];
  /** The bot's pending questions on a Needs-you item, each kept separate, or none. */
  questions: PendingQuestion[];
  /** The item's active wait (note, start time, linked automations), or null when the list reply carries none. */
  wait: WaitSummary | null;
  /** Workers linked to the item, each once by latest dispatch, or null when none link and the owning bot is not doing it itself. */
  workers: WorkerSummary[] | null;
  /**
   * Every dispatch id this item's dispatch links carry: each link's original id (`ref`) and
   * its latest id (`latest`), deduped in link order. Present only when a link carries an id.
   * Kept beside `workers` (which shows each worker once, by latest) because orphan matching
   * must count a worker as linked by either id, not only the latest one shown.
   */
  dispatchIds?: string[];
  /**
   * The item version from the list reply, present only when the reply carries a
   * usable one (a positive whole number). List replies often carry none: the
   * detail reply is the version source a board change checks against, and a
   * missing list version never blocks board-load resolution on its own.
   */
  version?: number;
}

/** One quick-reply option of a pending question: its label, any detail text, and whether it is the recommended pick. */
export interface QuestionOption {
  label: string;
  detail: string | null;
  recommended: boolean;
}

/**
 * One pending question (one decision of an ask): its id (the ask event's id, shared by
 * every decision of that ask, or null when the CLI gives none), its prompt, the ask's
 * context text when the CLI gives one, its options in reply order, and whether picking
 * several options is allowed.
 */
export interface PendingQuestion {
  id: string | null;
  prompt: string;
  context: string | null;
  options: QuestionOption[];
  multiple: boolean;
  /**
   * True when this decision arrived malformed (not an object, no usable prompt, or a
   * replies field that is present but not a list). A malformed decision poisons the
   * whole ask: the item reads complex and read-only, whatever the other decisions say.
   */
  malformed?: boolean;
}

/** Longest answer the box accepts, shared by the server check and the client box. */
export const MAX_ANSWER_LENGTH = 1_000;

/**
 * Reads the `question` field the CLI puts on a Needs-you item in list and detail replies,
 * one entry per decision, never merged: `eventId` names the ask, `decisions[].question`
 * is a prompt, `decisions[].replies[]` are that decision's own options (`label`, plus
 * `detail` and `recommended` when given), `decisions[].multi` marks a pick-several
 * decision, and the ask's context text rides as `context` (or `gist` on list replies).
 * Choices never cross decisions: a label repeated by another decision stays in both,
 * under its own question. A decision with no replies keeps its prompt with no options.
 *
 * A malformed decision (not an object, no usable prompt, or a replies field that is
 * present but not a list) is retained as a malformed entry, never dropped: dropping
 * it could leave a lone good decision looking answerable. Any malformed entry makes
 * the whole ask complex (see boardAnswerableQuestion).
 *
 * A decisions field that is present but not a list is a malformed declaration of
 * the whole ask, never a text-only ask in disguise: it reads as one malformed
 * entry carrying any usable text for display, and the ask reads complex.
 *
 * With no decisions field (or an empty one), the text-only ask the question view
 * carries as `text` reads as one free-text question with no options, under the same
 * `eventId` identity as a structured question with no replies. Anything else (no
 * question field, no usable text) reads as no pending questions.
 */
export function parsePendingQuestions(raw: unknown): PendingQuestion[] {
  if (!isObject(raw)) return [];
  const id = str(raw.eventId);
  const context = str(raw.context) ?? str(raw.gist);
  if (raw.decisions !== undefined && !Array.isArray(raw.decisions)) {
    return [
      {
        id,
        prompt: str(raw.text) ?? str(raw.body) ?? "",
        context,
        options: [],
        multiple: false,
        malformed: true,
      },
    ];
  }
  if (!Array.isArray(raw.decisions) || raw.decisions.length === 0) {
    const prompt = str(raw.text) ?? str(raw.body);
    return prompt ? [{ id, prompt, context, options: [], multiple: false }] : [];
  }
  const questions: PendingQuestion[] = [];
  for (const decision of raw.decisions) {
    if (!isObject(decision)) {
      questions.push({ id, prompt: "", context, options: [], multiple: false, malformed: true });
      continue;
    }
    const prompt = str(decision.question);
    const repliesBad = decision.replies !== undefined && !Array.isArray(decision.replies);
    const options: QuestionOption[] = [];
    if (Array.isArray(decision.replies)) {
      for (const reply of decision.replies) {
        if (typeof reply === "string") {
          const label = str(reply);
          if (label) options.push({ label, detail: null, recommended: false });
        } else if (isObject(reply)) {
          const label = str(reply.label);
          if (label) {
            options.push({
              label,
              detail: str(reply.detail),
              recommended: reply.recommended === true,
            });
          }
        }
      }
    }
    const entry: PendingQuestion = {
      id,
      prompt: prompt ?? "",
      context,
      options,
      multiple: decision.multi === true,
    };
    if (!prompt || repliesBad) entry.malformed = true;
    questions.push(entry);
  }
  return questions;
}

/**
 * The one question an item may be answered from the board, or null when it is not
 * board-answerable: exactly one pending question, single-selection, bindable to its
 * question id, and neither malformed nor prompt-less. A question with no structured
 * replies still counts (the free-text shape, structured or text-only); anything
 * else — several questions, a pick-several question, a malformed decision anywhere
 * in the ask, or no id to bind to — routes to Orca instead.
 */
export function boardAnswerableQuestion(
  questions: readonly PendingQuestion[],
): PendingQuestion | null {
  if (questions.length !== 1) return null;
  const question = questions[0] as PendingQuestion;
  if (question.multiple || question.id === null || question.malformed === true) return null;
  if (!question.prompt.trim()) return null;
  return question;
}

/** Whether the item's pending questions may be answered from the board. */
export const isBoardAnswerable = (questions: readonly PendingQuestion[]): boolean =>
  boardAnswerableQuestion(questions) !== null;
/** One automation linked to an item, as the list and detail replies carry it. */
export interface LinkedAutomation {
  id: string | null;
  name: string | null;
  /** Whether the automation is on, or null when the reply does not say. */
  active: boolean | null;
  /** When the automation next wakes the item, or null when no wake time is known. */
  wakesAt: number | null;
}

/**
 * An item's active wait: what the bot is waiting for, when the wait started, and the
 * automations linked to the item. The list reply already carries all of it, so the
 * board model needs no extra reads to show what will end a wait.
 */
export interface WaitSummary {
  text: string | null;
  startedAt: number | null;
  automations: LinkedAutomation[];
}

/** How a wait will end, as far as the loaded data says. */
export type WaitState = "known_wake" | "no_deadline" | "no_active_wait";

/** Shown when a Waiting item carries no active wait at all. */
export const NO_ACTIVE_WAIT_LABEL = "No active wait linked";

/** Shown when a wait is active but no wake time is known for it. */
export const NO_DEADLINE_LABEL = "No deadline set";

/** Automation link ids follow the same shape the detail reader accepts for its panel. */
const AUTOMATION_LINK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function linkedAutomations(links: unknown): LinkedAutomation[] {
  if (!Array.isArray(links)) return [];
  const out: LinkedAutomation[] = [];
  for (const link of links) {
    if (!isObject(link) || link.kind !== "automation") continue;
    const ref = str(link.ref);
    const fromRef =
      ref === null ? null : ref.startsWith("automation:") ? ref.slice("automation:".length) : ref;
    const id = str(link.automationId) ?? str(link.id) ?? fromRef;
    // No usable id: the link names nothing that can wake the item, so it gets no row and no wake.
    if (id === null || !AUTOMATION_LINK_ID.test(id)) continue;
    out.push({
      id,
      name: str(link.name),
      active: typeof link.active === "boolean" ? link.active : null,
      wakesAt: validTime(link.wakesAt),
    });
  }
  return out;
}

/**
 * Reads the `wait` field the CLI puts on a Waiting item (`{ text, at }`, or null) plus
 * the automation links beside it. Malformed pieces read as missing, never as errors: a
 * wait with no readable note or start still lists its usable linked automations, a link
 * with no usable id is dropped outright, and a reply with neither reads as no wait at all.
 */
export function parseWait(rawWait: unknown, rawLinks: unknown): WaitSummary | null {
  const automations = linkedAutomations(rawLinks);
  if (!isObject(rawWait)) {
    return automations.length ? { text: null, startedAt: null, automations } : null;
  }
  const text = str(rawWait.text);
  const startedAt = validTime(rawWait.at);
  if (text === null && startedAt === null && !automations.length) return null;
  return { text, startedAt, automations };
}

/**
 * The next wake one linked automation may claim, or null. Only an automation that is
 * exactly on counts: a paused automation, or one whose state the reply does not give
 * as a plain true, never claims a wake, whatever time it carries.
 */
export function automationWakeAt(automation: LinkedAutomation): number | null {
  return automation.active === true ? automation.wakesAt : null;
}

/** The earliest known next wake across the linked automations, or null when none is known. */
export function nextWakeAt(wait: WaitSummary | null): number | null {
  if (!wait) return null;
  let best: number | null = null;
  for (const automation of wait.automations) {
    const at = automationWakeAt(automation);
    if (at === null) continue;
    if (best === null || at < best) best = at;
  }
  return best;
}

/**
 * Which of the three wait states an item is in: a known next wake, an active wait with
 * no deadline known, or no active wait linked at all.
 */
export function waitState(wait: WaitSummary | null): WaitState {
  if (!wait || (wait.text === null && wait.startedAt === null)) return "no_active_wait";
  return nextWakeAt(wait) !== null ? "known_wake" : "no_deadline";
}

export interface Page {
  items: Item[];
  nextCursor: string | null;
  /** Rows on the page that could not be read as items. */
  skipped: number;
}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const itemNumber = (value: unknown): number | null => {
  const n = num(value);
  return n !== null && Number.isInteger(n) && n > 0 ? n : null;
};

/** Largest time a JS Date can hold, in ms. */
const MAX_DATE_MS = 8.64e15;

/** Returns the time as ms when it is a real, positive date; otherwise null. */
export function validTime(value: unknown): number | null {
  const ms = num(value);
  return ms === null || ms <= 0 || ms > MAX_DATE_MS ? null : ms;
}

/** How a linked worker reads: active, the owning bot itself, a failed finish, an undetermined state, or a good finish. */
export type WorkerState = "running" | "self" | "failed" | "unknown" | "finished";

/** The plain word for each worker state. Unknown is its own word, never a failure word. */
export const WORKER_STATE_LABELS: Record<WorkerState, string> = {
  running: "Running",
  self: "Self work",
  failed: "Failed",
  unknown: "State unknown",
  finished: "Finished",
};

/**
 * One worker linked to an item, shown once by its latest dispatch. `note` is the latest
 * progress note when one is known; `reportSubject` and `reportBody` are the final report
 * when the worker finished; `reason` is the failure reason when it failed. All text is
 * plain text. A null dispatch id is self work by the owning bot itself, with no dispatch
 * behind it. No summary exists for an item with no linked workers that is not self work:
 * those items stay unclassified and show no worker line.
 *
 * `pr` is the one pull request the summary shows, from the most recent dispatch row
 * that carries one. `prs` is present only when the worker's dispatches (its retries)
 * carry more than one distinct pull request between them: one entry per distinct
 * PR URL across all of the worker's rows, in first-mention order, carrying the
 * latest mention's state. Retries summarize to one worker for display, but a newer
 * retry must never hide a distinct PR an older dispatch linked, and a PR mentioned
 * again (closed, then reopened) counts at its latest state, so checks that ask
 * whether any linked PR is still open read `prs` wherever it is present, together
 * with `pr`.
 */
export interface WorkerSummary {
  dispatchId: string | null;
  agent: string | null;
  title: string | null;
  state: WorkerState;
  stateLabel: string;
  note: string | null;
  noteAt: number | null;
  reportSubject: string | null;
  reportBody: string | null;
  reason: string | null;
  startedAt: number | null;
  settledAt: number | null;
  pr: { number: number; url: string; state?: string | null } | null;
  /** Every distinct pull request across this worker's dispatches, latest state per URL, present only when there is more than one. */
  prs?: { number: number; url: string; state?: string | null }[];
}

/**
 * A worker or dispatch time as the CLI sends it: epoch ms, or a date string such as
 * "2026-12-20 09:23:07". Anything else reads as no time.
 */
export function workerTime(value: unknown): number | null {
  const ms = validTime(value);
  if (ms !== null) return ms;
  const text = str(value);
  if (text === null) return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_DATE_MS ? parsed : null;
}

const WORKER_RUNNING = new Set(["working", "running", "active", "in_progress", "dispatched"]);
const WORKER_FAILED = new Set([
  "failed",
  "failure",
  "error",
  "stopped",
  "canceled",
  "cancelled",
  "aborted",
]);
const WORKER_FINISHED = new Set(["completed", "succeeded", "success", "done", "finished"]);

/** Classifies one raw worker state word. A word the board does not know is unknown, never failed. */
export function classifyWorkerState(rawState: string | null): WorkerState {
  const state = rawState?.trim().toLowerCase().replaceAll("-", "_") ?? "";
  if (WORKER_RUNNING.has(state)) return "running";
  if (WORKER_FAILED.has(state)) return "failed";
  if (WORKER_FINISHED.has(state)) return "finished";
  return "unknown";
}

interface WorkerLinkRow {
  ref: string | null;
  latest: string | null;
  state: string | null;
  agent: string | null;
  title: string | null;
  startedAt: number | null;
  settledAt: number | null;
  reportSubject: string | null;
  reportBody: string | null;
  reason: string | null;
  note: string | null;
  noteAt: number | null;
  pr: { number: number; url: string; state?: string | null } | null;
  index: number;
}

function workerPrOf(link: Raw): { number: number; url: string; state?: string | null } | null {
  if (!isObject(link.pr)) return null;
  const url = str(link.pr.url);
  if (!url || !/^https?:\/\//.test(url)) return null;
  const state = str(link.pr.state);
  return { number: num(link.pr.number) ?? 0, url, ...(state ? { state } : {}) };
}

/** One dispatch link row as the item data carries it, or null when the row is not a dispatch link. */
function workerLinkRow(raw: unknown, index: number): WorkerLinkRow | null {
  if (!isObject(raw) || raw.kind !== "dispatch") return null;
  const report = isObject(raw.report) ? raw.report : null;
  return {
    ref: str(raw.ref),
    latest: str(raw.latest),
    state: str(raw.state),
    agent: str(raw.agent),
    title: str(raw.title),
    startedAt: workerTime(raw.startedAt),
    settledAt: workerTime(raw.settledAt),
    reportSubject: report ? str(report.subject) : null,
    reportBody: report ? str(report.body) : typeof raw.report === "string" ? str(raw.report) : null,
    reason: str(raw.reason),
    note: str(raw.progressNote) ?? str(raw.note),
    noteAt: workerTime(raw.progressUpdatedAt) ?? workerTime(raw.noteAt),
    pr: workerPrOf(raw),
    index,
  };
}

const rowTime = (row: WorkerLinkRow) => row.settledAt ?? row.startedAt ?? 0;

/**
 * Every dispatch id a link list carries, original and latest alike, deduped in link order.
 * Identity comes only from the ids themselves: a link row naming neither proves nothing.
 */
export function linkedDispatchIds(links: unknown): string[] {
  if (!Array.isArray(links)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const link of links) {
    const row = workerLinkRow(link, 0);
    if (!row) continue;
    for (const id of [row.ref, row.latest]) {
      if (id !== null && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

/** The self-work summary for an item the owning bot is doing itself, with no dispatch behind it. */
function selfWorkerSummary(): WorkerSummary {
  return {
    dispatchId: null,
    agent: null,
    title: null,
    state: "self",
    stateLabel: WORKER_STATE_LABELS.self,
    note: null,
    noteAt: null,
    reportSubject: null,
    reportBody: null,
    reason: null,
    startedAt: null,
    settledAt: null,
    pr: null,
  };
}

/**
 * The workers linked to one item, each shown once by its latest dispatch. Link rows prove
 * sameness only through their own ids: an original dispatch (`ref`) and its latest or home
 * dispatch (`latest`) are the same worker, and rows naming a shared id are one worker.
 * State, report, and reason read from the latest dispatch's own row only, so an older
 * dispatch settling later never overrides the latest outcome; other evidence merges with
 * the most recent row winning each field. Rows with no dispatch id prove no worker and are
 * dropped, never merged by name. With no dispatch links at all, an In progress item held
 * by its owning bot itself reads as self work; any dispatch link, even ID-less, or any
 * other item stays unclassified (null), so no worker is invented for it.
 */
export function summarizeWorkers(
  links: unknown,
  context: { owner: string; assigneeIsSelf: boolean; status: Status },
): WorkerSummary[] | null {
  const allRows = Array.isArray(links)
    ? links.flatMap((link, index) => workerLinkRow(link, index) ?? [])
    : [];
  const rows = allRows.filter((row) => row.ref !== null || row.latest !== null);
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    let at = id;
    while (parent.get(at) !== root) {
      const next = parent.get(at) as string;
      parent.set(at, root);
      at = next;
    }
    return root;
  };
  for (const row of rows) {
    const ids = [row.ref, row.latest].filter((id): id is string => id !== null);
    for (const id of ids) if (!parent.has(id)) parent.set(id, id);
    const first = ids[0] as string;
    for (const id of ids.slice(1)) parent.set(find(id), find(first));
  }
  const groups = new Map<string, WorkerLinkRow[]>();
  for (const row of rows) {
    const key = find((row.latest ?? row.ref) as string);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const summaries: WorkerSummary[] = [...groups.values()].map((group) => {
    const ordered = [...group].sort((a, b) => rowTime(a) - rowTime(b) || a.index - b.index);
    const latestRow = [...ordered].reverse().find((row) => row.latest !== null) ?? null;
    const newest = ordered[ordered.length - 1] as WorkerLinkRow;
    const pick = <K extends keyof WorkerLinkRow>(key: K): WorkerLinkRow[K] | null => {
      for (let i = ordered.length - 1; i >= 0; i--) {
        const value = (ordered[i] as WorkerLinkRow)[key];
        if (value !== null && value !== undefined) return value;
      }
      return null;
    };
    // State, report, and reason read from the latest dispatch's own row only: an older
    // dispatch settling later must never override the latest outcome. The dispatch's own
    // row names it as ref; rows only pointing at it as latest are older evidence.
    const dispatchId = latestRow?.latest ?? newest.latest ?? newest.ref;
    const ownRows = ordered.filter((row) => row.ref === dispatchId);
    const ownCandidates = ownRows.length
      ? ownRows
      : ordered.filter((row) => row.latest !== null && row.latest === dispatchId);
    const own = ownCandidates[ownCandidates.length - 1] ?? newest;
    const state = classifyWorkerState(own.state);
    const started = ordered.flatMap((row) => (row.startedAt === null ? [] : [row.startedAt]));
    const settled = ordered.flatMap((row) => (row.settledAt === null ? [] : [row.settledAt]));
    // Distinct PRs survive the retry merge by URL, at their latest mention: the
    // same PR linked on several rows is one PR carrying the last row's state (a
    // closed PR reopened on a retry is open again), and a newer retry's PR never
    // replaces an older distinct one.
    const distinctPrs = latestPrPerUrl(ordered.flatMap((row) => (row.pr === null ? [] : [row.pr])));
    return {
      dispatchId,
      agent: pick("agent") as string | null,
      title: pick("title") as string | null,
      state,
      stateLabel: WORKER_STATE_LABELS[state],
      note: pick("note") as string | null,
      noteAt: pick("noteAt") as number | null,
      reportSubject: own.reportSubject,
      reportBody: own.reportBody,
      reason: own.reason,
      startedAt: started.length ? Math.min(...started) : null,
      settledAt: settled.length ? Math.max(...settled) : null,
      pr: pick("pr") as WorkerSummary["pr"],
      // Present only when retries carried distinct PRs, so a single-PR worker
      // keeps the exact summary shape it had before.
      ...(distinctPrs.length > 1 ? { prs: distinctPrs } : {}),
    };
  });
  if (!summaries.length) {
    // Self work needs truly no dispatch links: even an ID-less dispatch link is a raw
    // dispatch row, so inventing self work over it would hide that link. Never guess it.
    return context.status === "in_progress" && context.assigneeIsSelf && allRows.length === 0
      ? [selfWorkerSummary()]
      : null;
  }
  return summaries.sort(compareWorkers);
}

/** Card pick order: running first, then failed, then the latest finish, then the rest. */
const WORKER_RANK: Record<WorkerState, number> = {
  running: 0,
  failed: 1,
  finished: 2,
  unknown: 3,
  self: 4,
};

const workerRecency = (worker: WorkerSummary) =>
  worker.settledAt ?? worker.noteAt ?? worker.startedAt ?? 0;

/** Orders workers for display lists and the card pick: rank first, then most recent first. */
export function compareWorkers(a: WorkerSummary, b: WorkerSummary): number {
  const rank = WORKER_RANK[a.state] - WORKER_RANK[b.state];
  if (rank !== 0) return rank;
  const recency = workerRecency(b) - workerRecency(a);
  if (recency !== 0) return recency;
  return (a.dispatchId ?? "").localeCompare(b.dispatchId ?? "");
}

/** The identity a card names for one worker: self work is the owning bot; otherwise the agent, else the work title. */
export function workerCardIdentity(worker: WorkerSummary, owner: string): string {
  if (worker.state === "self") return owner;
  return worker.agent ?? worker.title ?? "Worker";
}

/** The one worker a card names: running first, then failed, then the latest finish. */
export function primaryWorker(
  workers: readonly WorkerSummary[] | null | undefined,
): WorkerSummary | null {
  if (!workers?.length) return null;
  return [...workers].sort(compareWorkers)[0] ?? null;
}

/** One row of `orca bot work list --bot <name> --json`: a worker a bot started. */
export interface BotWorkRow {
  dispatchId: string;
  state: string | null;
  agent: string | null;
  title: string | null;
  startedAt: number | null;
  pr: { number: number; url: string; state?: string | null } | null;
  workspace: string | null;
  /** Where the work came from, as one plain label, or null when the row carries none. */
  source: string | null;
  /** The server the work runs under, as one plain label, or null when the row carries none. */
  server: string | null;
  /** The dispatch id this row retries, when the row carries one, else null. Id only, never a title. */
  retryOf: string | null;
  /** The dispatch id this row follows up, when the row carries one, else null. Id only, never a title. */
  followUpOf: string | null;
}

/**
 * One carried label (`source`, `server`, `workspace`) as plain text: the string itself, or
 * for an object its title, name, or id label, first usable wins. Anything else is null.
 */
function carriedLabel(value: unknown): string | null {
  if (isObject(value))
    return str(value.title) ?? str(value.name) ?? str(value.source) ?? str(value.id);
  return str(value);
}

/**
 * A lineage id as a work row may carry it: the id itself as a string, or an object
 * naming it by `id` or `dispatchId`. Anything else proves no lineage.
 */
function lineageId(value: unknown): string | null {
  if (isObject(value)) return str(value.id) ?? str(value.dispatchId);
  return str(value);
}

/** One parsed work-list reply: its rows, plus whether the reply itself says more rows were not read. */
export interface WorkListRead {
  rows: BotWorkRow[];
  /**
   * True when the reply signals a partial read: a non-empty `warning` text, a
   * `truncated: true` flag, or a `nextCursor` naming a page this single read did
   * not follow. Any of these marks the bot's coverage incomplete, like a failed
   * page, while the rows that did arrive still count as found evidence.
   */
  partial: boolean;
}

/** Parses the stdout of `orca bot work list --json`, keeping the reply's partial signal. Throws ParseError like parsePage. Rows without a dispatch id are dropped: with no id a row has no identity to match or list, and it is never matched by title or name instead. */
export function parseBotWorkListPage(stdout: string): WorkListRead {
  const result = successResult(stdout, "The Orca CLI could not list the bot's work.");
  if (!Array.isArray(result.items)) {
    throw new ParseError("The Orca CLI returned a work list without workers.");
  }
  const rows: BotWorkRow[] = [];
  for (const raw of result.items) {
    if (!isObject(raw)) continue;
    const dispatchId = str(raw.dispatchId);
    if (!dispatchId) continue;
    rows.push({
      dispatchId,
      state: str(raw.state),
      agent: str(raw.agent),
      title: str(raw.title),
      startedAt: workerTime(raw.startedAt),
      pr: workerPrOf(raw),
      workspace: carriedLabel(raw.workspace),
      source: carriedLabel(raw.source),
      server: carriedLabel(raw.server),
      retryOf: lineageId(raw.retryOf) ?? str(raw.retryOfDispatchId),
      followUpOf: lineageId(raw.followUpOf) ?? str(raw.followUpOfDispatchId),
    });
  }
  const partial =
    str(result.warning) !== null || result.truncated === true || str(result.nextCursor) !== null;
  return { rows, partial };
}

/** Parses the stdout of `orca bot work list --json`. Throws ParseError like parsePage. Rows without a dispatch id are dropped: with no id a row has no identity to match or list, and it is never matched by title or name instead. */
export function parseBotWorkList(stdout: string): BotWorkRow[] {
  return parseBotWorkListPage(stdout).rows;
}

/**
 * One active worker with no card: a work-list row whose dispatch id no loaded item links,
 * by original or latest id. Carries the row as the CLI sent it, plus the bot whose list
 * it came from. `state` is the raw state word; running is the only orphan state.
 */
export interface OrphanWorker {
  dispatchId: string;
  bot: string;
  agent: string | null;
  title: string | null;
  state: string | null;
  startedAt: number | null;
  pr: { number: number; url: string } | null;
  source: string | null;
  workspace: string | null;
  server: string | null;
}

/**
 * The orphan comparison for one board load. `complete` is false when any bot's work-list
 * page failed, timed out, or read partial, and then `total` is absent on purpose: the
 * client must not be able to read "no orphans" (or any count conclusion) from an
 * incomplete result, even when `orphans` is empty. Orphans found on bots that did read
 * are still listed. When `complete`, `total` is the deduped orphan count.
 */
export interface OrphanReport {
  complete: boolean;
  orphans: OrphanWorker[];
  /** The conclusion count, present only when coverage is complete. */
  total?: number;
  /** Bots whose work list could not be read this cycle, deduped. Empty when complete. */
  incompleteBots: string[];
  /**
   * When this comparison finished, stamped by the server as it publishes the
   * report. Absent on a comparison that has not been published with a time, so
   * the client shows no checked time rather than inventing one.
   */
  comparedAt?: number;
  /**
   * True while a newer comparison is already running: the orphans and
   * comparedAt above are the last finished check, carried alongside fresher
   * cards until the newer check lands, never silently current.
   */
  pending?: boolean;
}

/** One bot's successfully read work list, as fetched for the comparison. */
export interface BotWorkList {
  bot: string;
  rows: readonly BotWorkRow[];
}

/**
 * Every dispatch id any loaded item links, original and latest alike, deduped. An item's
 * carried `dispatchIds` (from its links) lead; each worker summary's dispatch id (its
 * latest) joins too, so items built without link ids still contribute their shown worker.
 */
export function collectLinkedDispatchIds(items: readonly Item[]): Set<string> {
  const linked = new Set<string>();
  for (const item of items) {
    for (const id of item.dispatchIds ?? []) linked.add(id);
    for (const worker of item.workers ?? []) {
      if (worker.dispatchId !== null) linked.add(worker.dispatchId);
    }
  }
  return linked;
}

/**
 * The workers with no card: active work-list rows whose dispatch id no loaded item links
 * by original or latest id. The rules, exactly:
 * - Active means the running classification only (`working`, `running`, `active`,
 *   `in_progress`, `dispatched`). Finished, failed, and unknown-state rows are never
 *   orphans: this view is about running work with no card.
 * - Identity is the dispatch id alone. A row with no usable id is neither matched (never
 *   by title or name similarity) nor listed: unmatched only when active and identifiable.
 * - A linked dispatch covers its retry and follow-up predecessors too: rows already
 *   read name them by dispatch id (`retryOf`, `followUpOf`), and coverage walks those
 *   edges transitively from every linked id, ids only. A running predecessor of a
 *   linked retry is therefore not an orphan, while a running row with no lineage to
 *   any linked dispatch still is.
 * - A dispatch id seen twice (one list repeating a row, or two bots listing it) lists
 *   once, first row wins; an id linked from two items is simply in the linked set.
 * - `failedBots` (a page that failed, timed out, or stopped partial) makes coverage
 *   incomplete overall and suppresses `total`; an empty successful list is
 *   complete-empty, distinct from failed.
 * Orphans sort newest start first (no start time last), then by dispatch id.
 */
export function findOrphanWorkers(
  linkedIds: Iterable<string>,
  perBot: readonly BotWorkList[],
  failedBots: readonly string[] = [],
): OrphanReport {
  const linked = new Set(linkedIds);
  // Lineage edges among the rows in hand: each row id to the predecessor ids it
  // names. Coverage then walks upstream from the linked ids, transitively.
  const predecessors = new Map<string, Set<string>>();
  for (const { rows } of perBot) {
    for (const row of rows) {
      const dispatchId = str(row.dispatchId);
      if (dispatchId === null) continue;
      for (const predecessor of [str(row.retryOf), str(row.followUpOf)]) {
        if (predecessor === null) continue;
        const edges = predecessors.get(dispatchId) ?? new Set<string>();
        edges.add(predecessor);
        predecessors.set(dispatchId, edges);
      }
    }
  }
  const covered = new Set(linked);
  const queue = [...linked];
  for (let at = 0; at < queue.length; at++) {
    for (const predecessor of predecessors.get(queue[at] as string) ?? []) {
      if (covered.has(predecessor)) continue;
      covered.add(predecessor);
      queue.push(predecessor);
    }
  }
  const incompleteBots = [...new Set(failedBots)];
  const seen = new Set<string>();
  const orphans: OrphanWorker[] = [];
  for (const { bot, rows } of perBot) {
    for (const row of rows) {
      const dispatchId = str(row.dispatchId);
      if (dispatchId === null || seen.has(dispatchId)) continue;
      seen.add(dispatchId);
      if (covered.has(dispatchId)) continue;
      if (classifyWorkerState(row.state) !== "running") continue;
      orphans.push({
        dispatchId,
        bot,
        agent: row.agent,
        title: row.title,
        state: row.state,
        startedAt: row.startedAt,
        pr: row.pr,
        source: row.source,
        workspace: row.workspace,
        server: row.server,
      });
    }
  }
  orphans.sort(
    (a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.dispatchId.localeCompare(b.dispatchId),
  );
  const complete = incompleteBots.length === 0;
  return {
    complete,
    orphans,
    ...(complete ? { total: orphans.length } : {}),
    incompleteBots,
  };
}

/** The progress fields of one dispatch, from `orca orchestration worker-show --json --full`. */
export interface WorkerProgress {
  dispatchId: string | null;
  note: string | null;
  noteAt: number | null;
  status: string | null;
  lastFailure: string | null;
  terminationReason: string | null;
}

/** Parses a worker-show reply's dispatch record. Throws ParseError like parsePage. */
export function parseWorkerProgress(stdout: string): WorkerProgress {
  const result = successResult(stdout, "The Orca CLI could not show the worker.");
  if (!isObject(result.dispatch)) {
    throw new ParseError("The Orca CLI returned a worker without a dispatch.");
  }
  const dispatch = result.dispatch;
  return {
    dispatchId: str(dispatch.id) ?? str(dispatch.dispatchId),
    note: str(dispatch.progressNote),
    noteAt: workerTime(dispatch.progressUpdatedAt),
    status: str(dispatch.status),
    lastFailure: str(dispatch.lastFailure),
    terminationReason: str(dispatch.terminationReason),
  };
}

function toStatus(value: unknown): Status | null {
  const s = str(value)?.toLowerCase().replaceAll("-", "_");
  if (s === "cancelled") return "canceled";
  switch (s) {
    case "needs_you":
    case "in_progress":
    case "waiting":
    case "planned":
    case "done":
    case "canceled":
      return s;
    default:
      return null;
  }
}

/** Every pull request a reply's links carry, in reply order. Unusable rows are skipped. */
function toPrs(links: unknown): { number: number; url: string; state?: string | null }[] {
  if (!Array.isArray(links)) return [];
  const prs: { number: number; url: string; state?: string | null }[] = [];
  for (const link of links) {
    if (!isObject(link) || link.kind !== "pr" || !isObject(link.pr)) continue;
    const url = str(link.pr.url);
    if (!url || !/^https?:\/\//.test(url)) continue;
    const state = str(link.pr.state);
    prs.push({ number: num(link.pr.number) ?? 0, url, ...(state ? { state } : {}) });
  }
  return prs;
}

type PrMention = { number: number; url: string; state?: string | null };

/**
 * One entry per distinct PR URL, in first-mention order, carrying the latest
 * mention in the list: a PR closed early in a reply and reopened later counts
 * once, at its reopened state, and the reverse (open, then closed) counts
 * closed. Distinct PRs each keep their own entry.
 */
function latestPrPerUrl(mentions: readonly PrMention[]): PrMention[] {
  const byUrl = new Map<string, PrMention>();
  for (const pr of mentions) byUrl.set(pr.url, pr);
  return [...byUrl.values()];
}

/** Normalizes one raw CLI item, or returns null when it lacks an id or a known status. */
export function normalizeItem(raw: unknown): Item | null {
  if (!isObject(raw)) return null;
  const id = str(raw.uid) ?? str(raw.id);
  const status = toStatus(raw.status);
  if (!id || !status) return null;
  const owner = (isObject(raw.owner) && str(raw.owner.name)) || "unknown";
  let assignee: string | null = null;
  let assigneeKind: "owner" | "bot" | null = null;
  if (isObject(raw.assignee)) {
    if (raw.assignee.kind === "owner") {
      assigneeKind = "owner";
      if (owner !== "You") assignee = "You";
    } else {
      const name = str(raw.assignee.name);
      if (name && name !== owner) {
        assignee = name;
        assigneeKind = "bot";
      }
    }
  }
  const assigneeIsSelf =
    isObject(raw.assignee) && raw.assignee.kind === "bot" && str(raw.assignee.name) === owner;
  const prs = toPrs(raw.links);
  const latestPrs = latestPrPerUrl(prs);
  return {
    id,
    number: itemNumber(raw.number),
    title: str(raw.title) ?? "Untitled",
    status,
    owner,
    assignee,
    assigneeKind,
    doneMeans: str(raw.doneMeans),
    description: str(raw.description),
    snoozedUntil: validTime(raw.snoozedUntil),
    changedAt:
      validTime(raw.lastActivityAt) ?? validTime(raw.updatedAt) ?? validTime(raw.createdAt) ?? 0,
    // Genuine activity stops before the creation fallback: null means the reply
    // carries no activity time at all, however old the card is.
    lastActivityAt: validTime(raw.lastActivityAt) ?? validTime(raw.updatedAt),
    // Event ids ride along only when the list reply carries them, so items from
    // replies without them keep no keys at all.
    ...(str(raw.lastEventId) ? { lastEventId: str(raw.lastEventId) } : {}),
    ...(str(raw.othersLastEventId) ? { othersLastEventId: str(raw.othersLastEventId) } : {}),
    createdAt: validTime(raw.createdAt) ?? 0,
    closedAt: validTime(raw.closedAt),
    pr: prs[0] ?? null,
    // The list carries one entry per distinct URL at its latest state; the card
    // link above stays the first mention, exactly as it always read.
    ...(latestPrs.length ? { prs: latestPrs } : {}),
    questions: parsePendingQuestions(raw.question),
    wait: parseWait(raw.wait, raw.links),
    workers: summarizeWorkers(raw.links, { owner, assigneeIsSelf, status }),
    // Only when a link actually carries an id, so id-less items keep no key at all.
    ...(() => {
      const ids = linkedDispatchIds(raw.links);
      return ids.length ? { dispatchIds: ids } : {};
    })(),
    // Only when the list reply carries a usable version, so older replies keep
    // no version key at all. The detail reply stays the checked version source.
    ...(() => {
      const version = num(raw.version);
      return version !== null && Number.isSafeInteger(version) && version > 0 ? { version } : {};
    })(),
  };
}

/** The item's ID as shown to people: the owning bot's name plus its number, like "Eng-Lead #16". */
export function itemLabel(item: Pick<Item, "owner" | "number">): string | null {
  return item.number === null ? null : `${item.owner} #${item.number}`;
}

/** The card's short ID: just the number, like "#101", since the card already shows the bot name. */
export function cardNumberLabel(item: Pick<Item, "number">): string | null {
  return item.number === null ? null : `#${item.number}`;
}

/** The plain column name for a status, with Canceled spelled out. */
export function statusDisplayLabel(status: Status): string {
  return status === "canceled"
    ? "Canceled"
    : (COLUMNS.find((column) => column.key === status)?.title ?? status);
}

/** One prerequisite named on a Depends on line: a bot name plus its item number. */
export interface DependencyRef {
  owner: string;
  number: number;
  /** The plain label, like "Eng-Lead #37". */
  label: string;
}

/** A prerequisite resolved against the full loaded item list. */
export interface ResolvedDependency extends DependencyRef {
  /** The loaded item's id, or null when no loaded item matches the bot and number. */
  itemId: string | null;
  title: string | null;
  status: Status | null;
  statusLabel: string | null;
  /** True only when the prerequisite's status is Done. */
  satisfied: boolean;
  missing: boolean;
  canceled: boolean;
}

/** What one item's Depends on line resolves to, plus where it sits for Ready next. */
export interface DependencyState {
  prerequisites: ResolvedDependency[];
  unsatisfied: ResolvedDependency[];
  /** The earliest unsatisfied prerequisite in recommended order, or null when none is unsatisfied. */
  blockedBy: ResolvedDependency | null;
  /** "Blocked by Eng-Lead #37", "Dependency loop", or "Malformed Depends on line", or null when not blocked that way. */
  blockedLabel: string | null;
  loop: boolean;
  /** A Depends on line is present but does not match the one valid grammar in full. */
  invalid: boolean;
  snoozed: boolean;
  /** No unsatisfied prerequisite, no loop, no malformed line, and not snoozed. */
  readyNext: boolean;
}

/** The result of reading one description's Depends on line. An invalid line yields no references. */
export interface ParsedDependsOn {
  /** True when a line starting with "Depends on:" is present, valid or not. */
  present: boolean;
  invalid: boolean;
  refs: DependencyRef[];
}

const DEPENDS_ENTRY = /^\[([A-Za-z0-9][A-Za-z0-9_.-]*) #(\d+)\]\(item:(\d+)\)$/;

/**
 * Reads the one Depends on line from an item description and validates the whole line as
 * written, end included: after "Depends on:" comes one or more
 * `[<Bot> #<number>](item:<number>)` entries separated by comma-space, the text number
 * equals the target number, the scheme is exactly `item:`, and nothing trails, not even
 * whitespace. More than one Depends on line is invalid as a whole, even when every line
 * is well formed. Any deviation makes the declaration invalid and yields no references
 * at all, so a partly good declaration never partly satisfies.
 */
export function parseDependsOnLine(description: string | null | undefined): ParsedDependsOn {
  if (!description) return { present: false, invalid: false, refs: [] };
  const declared = description
    .split(/\r?\n/)
    .filter((line) => line.trimStart().startsWith("Depends on:"));
  if (!declared.length) return { present: false, invalid: false, refs: [] };
  const invalid: ParsedDependsOn = { present: true, invalid: true, refs: [] };
  if (declared.length > 1) return invalid;
  // Leading indent is tolerated, but the rest of the line is validated exactly as written:
  // the end is never trimmed, so trailing spaces or tabs fail the entry match below.
  const line = (declared[0] as string).trimStart();
  const rest = line.slice("Depends on:".length);
  if (!rest.startsWith(" ") || rest.startsWith("  ")) return invalid;
  const entries = rest.slice(1).split(", ");
  const refs: DependencyRef[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const match = DEPENDS_ENTRY.exec(entry);
    if (!match) return invalid;
    const [, owner = "", textNumber = "", targetNumber = ""] = match;
    if (textNumber !== targetNumber) return invalid;
    const number = Number(textNumber);
    if (!Number.isSafeInteger(number) || number <= 0) return invalid;
    const key = `${owner}#${number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ owner, number, label: `${owner} #${number}` });
  }
  if (!refs.length) return invalid;
  return { present: true, invalid: false, refs };
}

/** The valid references on a Depends on line, or none when the line is absent or malformed. */
export function parseDependsOn(description: string | null | undefined): DependencyRef[] {
  return parseDependsOnLine(description).refs;
}

/** The leading rank number in a title like "7. Do the thing", or null when the title has none. */
export function rankPrefix(title: string): number | null {
  const match = /^\s*(\d+)[.)](?:\s+|$)/.exec(title);
  if (!match?.[1]) return null;
  const rank = Number(match[1]);
  return Number.isSafeInteger(rank) ? rank : null;
}

/**
 * Recommended order: the rank prefix first (titles with no rank go last), then the item number
 * (an item with no number goes last). Further ties keep the caller's order.
 */
export function compareRecommended(
  a: Pick<Item, "title" | "number">,
  b: Pick<Item, "title" | "number">,
): number {
  const rankA = rankPrefix(a.title) ?? Number.POSITIVE_INFINITY;
  const rankB = rankPrefix(b.title) ?? Number.POSITIVE_INFINITY;
  if (rankA !== rankB) return rankA - rankB;
  const numberA = a.number ?? Number.POSITIVE_INFINITY;
  const numberB = b.number ?? Number.POSITIVE_INFINITY;
  return numberA - numberB;
}

/** The parts of an item that dependency resolution reads. A detail subject may not be a full list item. */
export interface DependencySubject {
  id: string;
  owner: string;
  number: number | null;
  title: string;
  status?: Status;
  description?: string | null;
  snoozedUntil?: number | null;
}

const refKey = (owner: string, number: number) => `${owner}#${number}`;

const nodeKey = (node: DependencySubject) =>
  node.number === null ? `id:${node.id}` : refKey(node.owner, node.number);

function compareResolved(a: ResolvedDependency, b: ResolvedDependency): number {
  const byTitle = compareRecommended(
    { title: a.title ?? "", number: a.number },
    { title: b.title ?? "", number: b.number },
  );
  if (byTitle !== 0) return byTitle;
  const byOwner = a.owner.localeCompare(b.owner);
  return byOwner !== 0 ? byOwner : a.number - b.number;
}

/** The set of node keys that lie on a Depends on cycle, following edges to loaded prerequisites. */
function loopNodeKeys(
  nodes: readonly DependencySubject[],
  index: Map<string, DependencySubject>,
): Set<string> {
  const graph = new Map<string, string[]>();
  for (const node of nodes) {
    const targets: string[] = [];
    for (const ref of parseDependsOn(node.description)) {
      const target = index.get(refKey(ref.owner, ref.number));
      if (target) targets.push(nodeKey(target));
    }
    graph.set(nodeKey(node), targets);
  }
  const loops = new Set<string>();
  for (const node of nodes) {
    const start = nodeKey(node);
    const seen = new Set<string>();
    const stack = [...(graph.get(start) ?? [])];
    while (stack.length) {
      const key = stack.pop() as string;
      if (key === start) {
        loops.add(start);
        break;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      stack.push(...(graph.get(key) ?? []));
    }
  }
  return loops;
}

function stateForNode(
  node: DependencySubject,
  index: Map<string, DependencySubject>,
  loops: Set<string>,
  now: number,
): DependencyState {
  const parsed = parseDependsOnLine(node.description);
  const snoozed = (node.snoozedUntil ?? null) !== null && (node.snoozedUntil as number) > now;
  if (parsed.invalid) {
    return {
      prerequisites: [],
      unsatisfied: [],
      blockedBy: null,
      blockedLabel: "Malformed Depends on line",
      loop: false,
      invalid: true,
      snoozed,
      readyNext: false,
    };
  }
  const prerequisites: ResolvedDependency[] = parsed.refs.map((ref) => {
    const target = index.get(refKey(ref.owner, ref.number));
    const satisfied = target?.status === "done";
    return {
      ...ref,
      itemId: target?.id ?? null,
      title: target?.title ?? null,
      status: target?.status ?? null,
      statusLabel: target?.status ? statusDisplayLabel(target.status) : null,
      satisfied,
      missing: !target,
      canceled: target?.status === "canceled",
    } satisfies ResolvedDependency;
  });
  const unsatisfied = prerequisites.filter((prerequisite) => !prerequisite.satisfied);
  const byRecommended = (list: ResolvedDependency[]) => [...list].sort(compareResolved);
  const loop = loops.has(nodeKey(node));
  // A loop member is blocked by the loop itself, never blamed on a prerequisite,
  // not even a Done one that happens to sit on the cycle.
  const blockedBy = loop ? null : (byRecommended(unsatisfied)[0] ?? null);
  return {
    prerequisites,
    unsatisfied,
    blockedBy,
    blockedLabel: loop ? "Dependency loop" : blockedBy ? `Blocked by ${blockedBy.label}` : null,
    loop,
    invalid: false,
    snoozed,
    readyNext: !snoozed && !loop && unsatisfied.length === 0,
  };
}

function dependencyIndex(nodes: readonly DependencySubject[]): Map<string, DependencySubject> {
  const index = new Map<string, DependencySubject>();
  for (const node of nodes) {
    if (node.number === null) continue;
    const key = refKey(node.owner, node.number);
    if (!index.has(key)) index.set(key, node);
  }
  return index;
}

/**
 * Resolves every item's Depends on line against the full list given, before any board filtering.
 * A prerequisite is satisfied only when its status is Done; missing and Canceled never satisfy.
 */
/**
 * Whether a Planned card belongs in the Blocked group: any unfinished prerequisite
 * (missing and Canceled never satisfy), a dependency loop, or a malformed Depends on
 * line. Snooze never blocks on its own: a snoozed card with nothing unfinished is Ready.
 */
export function plannedBlocked(state: DependencyState | undefined): boolean {
  return !!state && (state.invalid || state.loop || state.unsatisfied.length > 0);
}

/**
 * Every card a blocked Planned card waits on, in recommended order, as plain labels.
 * A malformed line names itself, and a loop with nothing unfinished is named as a loop;
 * a card with no unfinished prerequisite waits on nothing.
 */
export function waitingOnLabels(state: DependencyState | undefined): string[] {
  if (!state) return [];
  if (state.invalid) return ["Malformed Depends on line"];
  const labels = [...state.unsatisfied]
    .sort(compareResolved)
    .map((prerequisite) => prerequisite.label);
  if (labels.length) return labels;
  return state.loop ? ["Dependency loop"] : [];
}

/**
 * Splits Planned cards into Ready and Blocked groups on dependency state alone, keeping
 * the order the cards arrive in inside each group. Every card lands in exactly one group.
 */
export function partitionPlanned<T extends { id: string }>(
  items: readonly T[],
  dependencies: ReadonlyMap<string, DependencyState>,
): { ready: T[]; blocked: T[] } {
  const ready: T[] = [];
  const blocked: T[] = [];
  for (const item of items) {
    if (plannedBlocked(dependencies.get(item.id))) blocked.push(item);
    else ready.push(item);
  }
  return { ready, blocked };
}

export function resolveDependencies(
  items: readonly Item[],
  now: number = Date.now(),
): Map<string, DependencyState> {
  const index = dependencyIndex(items);
  const loops = loopNodeKeys(items, index);
  const states = new Map<string, DependencyState>();
  for (const item of items) states.set(item.id, stateForNode(item, index, loops, now));
  return states;
}

/**
 * Resolves one subject's Depends on chain against the full list. The subject's own description
 * is the only source for this item's line: a line dropped there stays dropped, even when a
 * list snapshot still carries the old text. Used for the item detail, where the subject is
 * the detail read and the list is the board read.
 */
export function resolveDependencyChain(
  subject: DependencySubject,
  allItems: readonly Item[],
  now: number = Date.now(),
): DependencyState {
  const matched = allItems.find((item) => item.id === subject.id);
  const node: DependencySubject = {
    ...subject,
    description: subject.description ?? null,
    snoozedUntil: subject.snoozedUntil ?? matched?.snoozedUntil ?? null,
  };
  const nodes: DependencySubject[] = matched
    ? allItems.map((item) => (item.id === subject.id ? node : item))
    : [...allItems, node];
  const index = dependencyIndex(nodes);
  const loops = loopNodeKeys(nodes, index);
  return stateForNode(node, index, loops, now);
}

/**
 * The item to open for a chain entry: the loaded card when the client list has it, else a
 * stub built from the resolved prerequisite so the detail still opens by that item's id.
 */
export function chainOpenTarget(items: readonly Item[], prerequisite: ResolvedDependency): Item {
  const found = prerequisite.itemId
    ? items.find((item) => item.id === prerequisite.itemId)
    : undefined;
  if (found) return found;
  return {
    id: prerequisite.itemId ?? "",
    number: prerequisite.number,
    title: prerequisite.title ?? prerequisite.label,
    status: prerequisite.status ?? "planned",
    owner: prerequisite.owner,
    assignee: null,
    assigneeKind: null,
    doneMeans: null,
    description: null,
    snoozedUntil: null,
    changedAt: 0,
    createdAt: 0,
    closedAt: null,
    pr: null,
    questions: [],
    wait: null,
    workers: null,
  };
}

export class ParseError extends Error {}

/** Parses CLI JSON and returns `result` from a well-formed success envelope. */
function successResult(stdout: string, fallback: string): Raw {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new ParseError("The Orca CLI returned output that is not JSON.");
  }
  if (!isObject(data)) throw new ParseError("The Orca CLI returned an unexpected shape.");
  if (data.ok === false) {
    const message = isObject(data.error) ? str(data.error.message) : null;
    throw new ParseError(message ?? fallback);
  }
  if (data.ok !== true || !isObject(data.result)) {
    throw new ParseError("The Orca CLI returned a reply without a result.");
  }
  return data.result;
}

/** Parses the stdout of `orca bot item list --json`. Throws ParseError on bad JSON or a CLI error. */
export function parsePage(stdout: string): Page {
  const result = successResult(stdout, "The Orca CLI reported an error.");
  if (!Array.isArray(result.items)) {
    throw new ParseError("The Orca CLI returned a page without an item list.");
  }
  const cursor = result.nextCursor;
  if (cursor !== undefined && cursor !== null && str(cursor) === null) {
    throw new ParseError("The Orca CLI returned an invalid page cursor.");
  }
  const items: Item[] = [];
  let skipped = 0;
  for (const raw of result.items) {
    const item = normalizeItem(raw);
    if (item) items.push(item);
    else skipped++;
  }
  return { items, nextCursor: str(cursor), skipped };
}

/** Builds the read warning from the unreadable-row count and any early stops, or null. */
export function readWarning(skipped: number, stopped: string[] = []): string | null {
  const parts: string[] = [];
  if (skipped > 0) parts.push(`${skipped} ${skipped === 1 ? "item" : "items"} could not be read.`);
  if (stopped.length) parts.push(`Some items may be missing (${stopped.join("; ")}).`);
  return parts.length ? parts.join(" ") : null;
}

/** Total unreadable rows across pages. */
export const countSkipped = (pages: Page[]): number =>
  pages.reduce((sum, page) => sum + page.skipped, 0);

/** Joins pages in order; the first copy of an id wins. */
export function mergePages(pages: Page[]): Item[] {
  const seen = new Set<string>();
  const out: Item[] = [];
  for (const page of pages) {
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

export type ColumnKey = Exclude<Status, "canceled">;

export const COLUMNS: { key: ColumnKey; title: string }[] = [
  { key: "needs_you", title: "Needs you" },
  { key: "in_progress", title: "In progress" },
  { key: "waiting", title: "Waiting" },
  { key: "planned", title: "Planned" },
  { key: "done", title: "Done" },
];

/**
 * Reads a saved column order: a JSON list of column ids. Nothing stored, malformed JSON, a
 * non-list value, or any entry that is not a non-empty string reads as null, so the default
 * order shows. A repeated id keeps its first place. Ids with no matching column stay in the
 * list; ordering ignores them.
 */
export function parseColumnOrder(value: string | null): string[] | null {
  if (!value) return null;
  let data: unknown;
  try {
    data = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(data)) return null;
  const checked: string[] = [];
  for (const entry of data) {
    if (typeof entry !== "string" || entry.trim() === "") return null;
    checked.push(entry.trim());
  }
  return [...new Set(checked)];
}

/**
 * The display order for `defaultKeys` under a saved order: saved ids that match a current
 * key come first in saved sequence, then every other current key in default order. Saved
 * ids with no current key are ignored. Neither input is changed.
 */
export function orderedColumnKeys(
  defaultKeys: readonly string[],
  saved: readonly string[] | null,
): string[] {
  if (!saved?.length) return [...defaultKeys];
  const available = new Set(defaultKeys);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of saved) {
    if (!available.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  for (const key of defaultKeys) {
    if (!seen.has(key)) out.push(key);
  }
  return out;
}

/**
 * Moves `key` to `insertIndex` in the list with `key` taken out, clamped to either end,
 * so index 0 is the front and the list length minus one is the end. An unknown `key`
 * leaves the order unchanged.
 */
export function moveColumnKey(keys: readonly string[], key: string, insertIndex: number): string[] {
  const without = keys.filter((candidate) => candidate !== key);
  if (without.length === keys.length) return [...keys];
  const at = Math.max(0, Math.min(Math.trunc(insertIndex) || 0, without.length));
  without.splice(at, 0, key);
  return without;
}

/**
 * The one saved settings value: the arranged column order (hidden columns included), the
 * hidden columns, the hidden bots, and whether the Planned Blocked group is open.
 * plannedBlockedOpen is absent when closed, so older saved values keep reading as closed.
 */
export interface ColumnSettings {
  order: string[];
  hidden: string[];
  hiddenBots: string[];
  plannedBlockedOpen?: boolean;
}

/** The settings fragment carrying the Blocked-open choice, present only when it is open. */
function blockedOpenPart(settings: ColumnSettings | null): { plannedBlockedOpen?: boolean } {
  return settings?.plannedBlockedOpen === true ? { plannedBlockedOpen: true } : {};
}

/** The usable ids in a stored list field: non-empty strings only, first place kept for repeats. */
function cleanIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (id !== "" && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Reads a saved column settings value. Nothing stored, malformed JSON, or a non-object
 * value reads as null. A field with the wrong type reads as an empty list for that field
 * alone, and entries that are not non-empty strings are dropped, so valid entries survive
 * a partly malformed value.
 */
export function parseColumnSettings(value: string | null): ColumnSettings | null {
  if (!value) return null;
  let data: unknown;
  try {
    data = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  return {
    order: cleanIdList(data.order),
    hidden: cleanIdList(data.hidden),
    hiddenBots: cleanIdList(data.hiddenBots),
    // Anything but an exact true reads as closed: absent, or a malformed value, falls back.
    ...(data.plannedBlockedOpen === true ? { plannedBlockedOpen: true } : {}),
  };
}

/**
 * The column settings to start with: the shared store when it is present (an unusable
 * value there means defaults), else the older order-only saved value folded into the
 * shared shape, else defaults.
 */
export function initialColumnSettings(
  stored: string | null,
  legacyStored: string | null,
): ColumnSettings {
  if (stored !== null)
    return parseColumnSettings(stored) ?? { order: [], hidden: [], hiddenBots: [] };
  const legacy = parseColumnOrder(legacyStored);
  return legacy
    ? { order: legacy, hidden: [], hiddenBots: [] }
    : { order: [], hidden: [], hiddenBots: [] };
}

/**
 * The columns to show, in saved order: the ordered keys with the hidden ones taken out.
 * A hidden column keeps its saved place, so showing it again puts it back there.
 */
export function visibleColumnKeys(
  defaultKeys: readonly string[],
  settings: ColumnSettings | null,
): string[] {
  const hidden = new Set(settings?.hidden ?? []);
  return orderedColumnKeys(defaultKeys, settings?.order ?? null).filter((key) => !hidden.has(key));
}

/** The settings with one column hidden or shown. The saved order is kept either way. */
export function setColumnHidden(
  settings: ColumnSettings | null,
  key: string,
  hidden: boolean,
): ColumnSettings {
  const base = settings ?? { order: [], hidden: [], hiddenBots: [] };
  const ids = new Set(base.hidden);
  if (hidden) ids.add(key);
  else ids.delete(key);
  return {
    order: [...base.order],
    hidden: [...ids],
    hiddenBots: [...base.hiddenBots],
    ...blockedOpenPart(base),
  };
}

/**
 * The settings with one bot hidden or shown. Names with no current bot stay in the list,
 * so a bot that is away for now keeps its choice when it comes back.
 */
export function setBotHidden(
  settings: ColumnSettings | null,
  name: string,
  hidden: boolean,
): ColumnSettings {
  const base = settings ?? { order: [], hidden: [], hiddenBots: [] };
  const names = new Set(base.hiddenBots);
  if (hidden) names.add(name);
  else names.delete(name);
  return {
    order: [...base.order],
    hidden: [...base.hidden],
    hiddenBots: [...names],
    ...blockedOpenPart(base),
  };
}

/** The settings with the Planned Blocked group open or folded. Closed drops the field. */
export function setPlannedBlockedOpen(
  settings: ColumnSettings | null,
  open: boolean,
): ColumnSettings {
  const base = settings ?? { order: [], hidden: [], hiddenBots: [] };
  return {
    order: [...base.order],
    hidden: [...base.hidden],
    hiddenBots: [...base.hiddenBots],
    ...(open ? { plannedBlockedOpen: true } : {}),
  };
}

/** The items whose owning bot is not hidden. Names with no current bot simply match nothing. */
export function excludeHiddenBots<T extends { owner: string }>(
  items: readonly T[],
  settings: ColumnSettings | null,
): T[] {
  if (!settings?.hiddenBots.length) return [...items];
  const hidden = new Set(settings.hiddenBots);
  return items.filter((item) => !hidden.has(item.owner));
}

/**
 * Merges a newly arranged visible order into the full saved order: the visible entries
 * take the slots that visible columns occupied, in the new sequence, while entries for
 * hidden or currently absent columns keep their slots. Visible entries with no slot in
 * the full order are appended at the end.
 */
export function mergeVisibleOrder(
  fullOrder: readonly string[],
  visibleOrder: readonly string[],
): string[] {
  const visible = new Set(visibleOrder);
  const queue = [...visibleOrder];
  const out: string[] = [];
  for (const entry of fullOrder) {
    if (!visible.has(entry)) {
      out.push(entry);
      continue;
    }
    const next = queue.shift();
    if (next !== undefined) out.push(next);
  }
  out.push(...queue);
  return out;
}

/** A column section's layout box, for working out where a drag would land. */
export interface ColumnRect {
  key: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Where a drag would insert its column: a place in the list with the dragged column taken out, and the section the insertion bar marks. */
export interface InsertionSlot {
  index: number;
  targetKey: string | null;
  before: boolean;
}

/**
 * The insertion slot for a pointer over laid-out columns. Columns are grouped into rows
 * by their tops; the pointer Y picks the row, then X is compared only with that row's
 * columns, so a wrapped multi-row layout inserts where the pointer actually is. When
 * every row holds just one column (a single-column stack), Y is compared with the
 * columns' vertical midpoints in stack order instead. The layout is classified from
 * all rectangles, dragged column included; it is filtered out only when the insertion
 * candidates are built.
 */
export function insertionSlot(
  rects: readonly ColumnRect[],
  dragKey: string,
  clientX: number,
  clientY: number,
): InsertionSlot {
  const others = rects.filter((rect) => rect.key !== dragKey);
  const first = others[0];
  if (!first) return { index: 0, targetKey: null, before: true };
  const groupRows = (list: readonly ColumnRect[]): ColumnRect[][] => {
    const grouped: ColumnRect[][] = [];
    for (const rect of list) {
      const row = grouped[grouped.length - 1];
      const rowTop = row?.[0]?.top;
      if (row && rowTop !== undefined && Math.abs(rect.top - rowTop) <= 4) row.push(rect);
      else grouped.push([rect]);
    }
    return grouped;
  };
  // Classify the layout from every section, dragged column included: a horizontal
  // board with just two visible columns still has a row partner for the dragged one.
  // Filtering it out first would misread that board as a single-column stack.
  const rows = groupRows(others);
  // Single-column stack: every row holds one column, so the pointer Y decides against
  // the vertical midpoints in stack order. X says nothing useful here.
  if (groupRows(rects).every((row) => row.length === 1)) {
    for (const rect of others) {
      if (clientY < rect.top + rect.height / 2) {
        return { index: others.indexOf(rect), targetKey: rect.key, before: true };
      }
    }
    const last = others[others.length - 1] ?? first;
    return { index: others.length, targetKey: last.key, before: false };
  }
  let targetRow = rows[rows.length - 1] ?? [first];
  for (const row of rows) {
    const bottom = Math.max(...row.map((rect) => rect.top + rect.height));
    if (clientY <= bottom) {
      targetRow = row;
      break;
    }
  }
  for (const rect of targetRow) {
    if (clientX < rect.left + rect.width / 2) {
      return { index: others.indexOf(rect), targetKey: rect.key, before: true };
    }
  }
  const last = targetRow[targetRow.length - 1];
  if (!last) return { index: others.length, targetKey: first.key, before: false };
  return { index: others.indexOf(last) + 1, targetKey: last.key, before: false };
}

export const DONE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** How far in the future a Done date may be before it counts as wrong. */
export const CLOCK_SKEW_MS = 60_000;

/**
 * What clicking Clear in the Done header stores: the click time, plus the ids of the Done
 * cards shown at that moment. A stored id stays hidden whatever its times say, so a card
 * already on screen does not come back through clock skew or later activity.
 */
export interface DoneClearState {
  at: number;
  ids: string[];
}

function checkedDoneClear(at: unknown, ids: unknown, now: number): DoneClearState | null {
  const time = validTime(at);
  if (time === null || time > now + CLOCK_SKEW_MS) return null;
  if (!Array.isArray(ids)) return null;
  const checked: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || id === "") return null;
    checked.push(id);
  }
  return { at: time, ids: checked };
}

/**
 * Reads a stored Clear state. Malformed JSON, a bad or far-future time, or bad ids mean
 * no clear state at all, so the usual Done list shows.
 */
export function parseDoneClear(value: string | null, now: number): DoneClearState | null {
  if (!value) return null;
  let data: unknown;
  try {
    data = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  return checkedDoneClear(data.at, data.ids, now);
}

/**
 * Builds the clear state for a Clear click from the Done card ids rendered at that
 * moment, keeping any ids from an earlier clear. Rendered ids are the ones on screen,
 * even when a card has just crossed the 24-hour boundary since the last render.
 */
export function doneClearAt(
  at: number,
  renderedIds: readonly string[],
  previous?: DoneClearState | null,
): DoneClearState {
  return {
    at,
    ids: [...new Set([...(previous?.ids ?? []), ...renderedIds.filter((id) => id !== "")])],
  };
}

/**
 * The Clear click capture as the handler in the client runs it: build the new state
 * from the rendered Done ids (with any earlier clear kept) and store it, returning
 * the stored state. The browser supplies the rendered ids and the storage write.
 */
export function captureDoneClear(options: {
  at: number;
  renderedIds: readonly string[];
  previous?: DoneClearState | null;
  store: (state: DoneClearState) => void;
}): DoneClearState {
  const state = doneClearAt(options.at, options.renderedIds, options.previous);
  options.store(state);
  return state;
}

export function columnFor(status: Status): ColumnKey | null {
  return status === "canceled" ? null : status;
}

export interface Column {
  key: ColumnKey;
  title: string;
  items: Item[];
}

/**
 * Whether the item is snoozed at `now`: the list reply carries a future return time.
 * A cleared snooze reads as null (or absent at parse time, which also reads as null),
 * and a return time at or past `now` no longer snoozes, so only a time still ahead hides.
 */
export function isSnoozed(item: Pick<Item, "snoozedUntil">, now: number): boolean {
  return item.snoozedUntil !== null && item.snoozedUntil > now;
}

/** The return label for a snoozed item, like "in 3h", or null when it is not snoozed at `now`. */
export function snoozedReturnLabel(item: Pick<Item, "snoozedUntil">, now: number): string | null {
  return isSnoozed(item, now) ? untilLabel(item.snoozedUntil as number, now) : null;
}

/** Shown in the Snoozed list when a snapshot row's return time has since passed. */
export const SNOOZED_OVERDUE_LABEL = "Return due";

/**
 * The Snoozed list label for one snapshot row at `now`: "Returns in 3h" while its return
 * time is still ahead, or the overdue label once that time has passed. A row from the
 * snapshot that hid the card keeps its label here until a refresh replaces the snapshot,
 * so an expiry between refreshes never makes the card vanish from everywhere at once.
 * Null only when the item carries no snooze at all.
 */
export function snoozedListLabel(item: Pick<Item, "snoozedUntil">, now: number): string | null {
  if (item.snoozedUntil === null) return null;
  const future = snoozedReturnLabel(item, now);
  return future === null ? SNOOZED_OVERDUE_LABEL : `Returns ${future}`;
}

export interface Board {
  columns: Column[];
  /** Cards snoozed into the future, soonest return first. They sit in no column while snoozed. */
  snoozed: Item[];
  /** Every bot that owns a visible item, for the filter picker. */
  bots: string[];
  /** The chosen bots that own a visible item. Empty means every bot is shown. */
  selected: string[];
  /** Dependency resolution for every loaded item, keyed by item id, worked out before filtering. */
  dependencies: Map<string, DependencyState>;
}

export function buildBoard(
  items: Item[],
  options: {
    now: number;
    /**
     * The instant snooze visibility is judged at, for every render from one loaded
     * payload. Defaults to `now`. The board passes the payload load instant here so a
     * local redraw after a return time passes cannot resurrect the card from the old
     * snapshot; only the next refresh, which replaces both, brings it back.
     */
    snoozeNow?: number;
    bots?: readonly string[];
    doneClear?: DoneClearState | null;
    columnSettings?: ColumnSettings | null;
  },
): Board {
  const snoozeNow = options.snoozeNow ?? options.now;
  // Dependencies resolve against the full loaded list first, so a prerequisite still counts
  // when the bot filter, a hidden bot or column, or a Done clear takes it out of view.
  // Their snooze state is snooze visibility too, so it shares the comparison instant.
  const dependencies = resolveDependencies(items, snoozeNow);
  const clear = options.doneClear
    ? checkedDoneClear(options.doneClear.at, options.doneClear.ids, options.now)
    : null;
  const clearIds = new Set(clear?.ids ?? []);
  const visible = items.filter((item) => {
    const key = columnFor(item.status);
    if (!key) return false;
    if (key !== "done") return true;
    // A comment after an item is done changes its activity time, so the cutoff uses closedAt.
    const closedAt = item.closedAt ?? item.changedAt;
    // Stored ids and the clear time both hide cards; the 24-hour rule applies on top.
    if (clear && (clearIds.has(item.id) || closedAt <= clear.at)) return false;
    const age = options.now - closedAt;
    return age <= DONE_WINDOW_MS && age >= -CLOCK_SKEW_MS;
  });
  const bots = [...new Set(visible.map((item) => item.owner))].sort((a, b) => a.localeCompare(b));
  const selected = bots.filter((name) => options.bots?.includes(name));
  const picked = selected.length
    ? visible.filter((item) => selected.includes(item.owner))
    : visible;
  // The pick-to-show choice applies first; hidden bots are then taken out even when picked.
  const shown = excludeHiddenBots(picked, options.columnSettings ?? null);
  // A card snoozed into the future leaves the normal columns and counts, and waits in
  // its own list instead. An expired or cleared snooze is no snooze at all, so the card
  // is back in its column at the next build with no clearing step on the board.
  const snoozed = shown
    .filter((item) => isSnoozed(item, snoozeNow))
    .sort(
      (a, b) =>
        (a.snoozedUntil as number) - (b.snoozedUntil as number) ||
        b.changedAt - a.changedAt ||
        a.id.localeCompare(b.id),
    );
  const unsnoozed = shown.filter((item) => !isSnoozed(item, snoozeNow));
  const byKey = new Map<ColumnKey, Column>(
    COLUMNS.map(({ key, title }) => [
      key,
      {
        key,
        title,
        items:
          key === "planned"
            ? unsnoozed
                .filter((item) => columnFor(item.status) === key)
                .sort((a, b) => {
                  // Planned only: Ready-next cards first, then the rest, each in recommended order.
                  const readyA = dependencies.get(a.id)?.readyNext ? 0 : 1;
                  const readyB = dependencies.get(b.id)?.readyNext ? 0 : 1;
                  if (readyA !== readyB) return readyA - readyB;
                  const recommended = compareRecommended(a, b);
                  if (recommended !== 0) return recommended;
                  return b.changedAt - a.changedAt || a.id.localeCompare(b.id);
                })
            : unsnoozed
                .filter((item) => columnFor(item.status) === key)
                .sort((a, b) => b.changedAt - a.changedAt),
      },
    ]),
  );
  const columns = visibleColumnKeys(
    COLUMNS.map((column) => column.key),
    options.columnSettings ?? null,
  ).flatMap((key) => {
    const column = byKey.get(key as ColumnKey);
    return column ? [column] : [];
  });
  return { columns, snoozed, bots, selected, dependencies };
}

/** Parses the stdout of `orca bot list --json` into bot names. Throws ParseError like parsePage. */
export function parseBotList(stdout: string): string[] {
  const result = successResult(stdout, "The Orca CLI could not list bots.");
  if (!Array.isArray(result.bots)) {
    throw new ParseError("The Orca CLI returned a bot list without bots.");
  }
  return result.bots.map((bot) => {
    const name = isObject(bot) ? str(bot.name) : null;
    if (!name) throw new ParseError("The Orca CLI listed a bot without a name.");
    return name;
  });
}

/** Short time-until like "in 5m" for a future wake; a past time reads like relativeTime. */
export function untilLabel(at: number, now: number): string {
  const ms = at - now;
  if (ms <= 0) return relativeTime(at, now);
  const seconds = Math.floor(ms / 1000);
  if (seconds < 5) return "in a few seconds";
  if (seconds < 60) return `in ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `in ${hours}h`;
  return `in ${Math.floor(hours / 24)}d`;
}

/** Short relative time like "5m ago". Future times read as "just now". */
export function relativeTime(then: number, now: number): string {
  const seconds = Math.floor((now - then) / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * One board change waiting for its owning bot, as the board payload carries it
 * while the change is pending. The fingerprint and the request-time card time
 * the server checks resolution against stay server-side only: a client needs
 * the target, the note or reason, who was asked, and when the wait ends.
 * `woken` says whether the one wake POST reached its receiver (2xx); a missing
 * or failing wake still leaves the change pending, exactly like a saved card
 * whose wake failed. Pending is never applied: the card still shows its old
 * status and owner until a later load shows the target state.
 */
export interface PendingBoardChangeSummary {
  itemId: string;
  number: number | null;
  title: string;
  /** The owning bot at request time, or "unknown" when the card named none. */
  owner: string;
  /** The bot the wake went to: the owner, or Chief when no owner resolved. */
  routedTo: string;
  /** True when the wake went to Chief only because no owner bot resolved. */
  fallbackToChief: boolean;
  /** The detail version the request was checked against. */
  expectedVersion: number;
  /** The requested status in board spelling, or null for a bot change. */
  targetStatus: Status | null;
  /** The requested owning bot (stored name), or null for a status change. */
  targetBot: string | null;
  /** The wait note verbatim (ends trimmed), or null when the change carries none. */
  note: string | null;
  /** The cancel reason verbatim (ends trimmed), or null when the change carries none. */
  reason: string | null;
  state: "pending";
  requestedAt: number;
  /** When the pending record ends. After this the client may ask again. */
  expiresAt: number;
  woken: boolean;
}

/** Body of GET /api/items. */
export type ItemsResponse =
  | {
      ok: true;
      items: Item[];
      fetchedAt: number;
      /** Set when the read stopped early, so `items` may be missing some cards. */
      warning?: string;
      /**
       * Workers with no card, compared server-side on this load path. Absent until the
       * first comparison lands (paint-first, and in fixture mode where no comparison
       * runs): absent means not checked yet, never "no orphans". When present with
       * `complete: false`, `total` is absent too, so no all-clear can be read from it.
       */
      orphans?: OrphanReport;
      /**
       * Board changes waiting for their owning bot, attached by the server
       * while any are pending. Absent when none are pending, so loads with no
       * pending change keep the exact body shape they always had. An entry
       * disappears when its change lands, is superseded by a newer version,
       * or expires (see src/board-change.ts for the exact rules).
       */
      pendingBoardChanges?: PendingBoardChangeSummary[];
    }
  | { ok: false; error: string; fetchedAt: number };

/**
 * One structured item reference a message carries in its payload, as read by the server:
 * the item uid when given, the owning bot's name (`itemOwner` in the payload), and the
 * bot's own number for the item. Any part may be missing; a reference with only a number
 * is a bare number, handled like bare text below.
 */
export interface MessageItemRef {
  uid: string | null;
  owner: string | null;
  number: number | null;
}

/**
 * One bot-to-bot message from `orca orchestration inbox --json --full`, as the board
 * serves it. `from` is the sender handle (the concise `from`, else the full
 * `from_handle`) and `to` the same for the recipient, or null when the row names none.
 * In real inbox data those handles are machine ids (`orca_session_id:<uuid>`,
 * `structworker_<uuid>`, `run:<id>`), never names to show a person: `fromName` and
 * `toName` carry the resolved bot name for each side when one is known (from the
 * payload's own sender name, or the bot whose chat list holds the session), and are
 * absent when nobody could name that side. Handles stay in `from`/`to` for internal
 * use; only the names are labels to read. `at` is the send time in ms from the full
 * row's `created_at`, or null when the row carries no usable time. `body` is the whole
 * body with `--full`; the concise view's 200-character preview is only ever a fallback.
 * `itemRefs` are the structured references read from the payload.
 */
export interface BotMessage {
  id: string;
  from: string;
  to: string | null;
  /** The sender bot's name, when known. Absent on rows read without a name source. */
  fromName?: string | null;
  /** The recipient bot's name, when known. Absent on rows read without a name source. */
  toName?: string | null;
  subject: string;
  body: string;
  at: number | null;
  type: string | null;
  itemRefs: MessageItemRef[];
}

const UUID_TOKEN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const HANDLE_PREFIX = /^[A-Za-z][A-Za-z0-9_-]*:/;

/**
 * Whether a sender or recipient value reads as a machine handle rather than a name a
 * person can read: a prefixed handle (`orca_session_id:...`, `run:...`), anything
 * carrying a UUID (a bare session id, `structworker_<uuid>`), a `structworker_` token,
 * or the "Unknown" placeholder a row gets when it names nobody. Plain bot names carry
 * none of these shapes.
 */
export function isMessageHandle(value: string): boolean {
  const text = value.trim();
  return (
    text === "" ||
    text === "Unknown" ||
    UUID_TOKEN.test(text) ||
    HANDLE_PREFIX.test(text) ||
    /^structworker[_-]/i.test(text)
  );
}

/** A name a person can read, or null when the value is empty or handle-shaped. */
function plainName(value: string | null | undefined): string | null {
  if (!value) return null;
  const name = value.trim();
  return name === "" || isMessageHandle(name) ? null : name;
}

/**
 * The one route label every message list shows for a message: who sent it and who it
 * went to, as names. A known bot name wins on each side; a plain (non-handle) handle
 * is already a name and shows as itself. An unknown side never shows its raw handle:
 * an unknown recipient is left off, an unknown sender reads as "Another bot", and a
 * message known on neither side reads as just "Another bot". A self-addressed message
 * names that bot once. This runs at render time on whatever handles a row carries,
 * so messages stored before names were resolved still read cleanly.
 */
export function messageRouteLabel(
  message: Pick<BotMessage, "from" | "to" | "fromName" | "toName">,
): string {
  const from = plainName(message.fromName) ?? plainName(message.from);
  const to = message.to === null ? null : (plainName(message.toName) ?? plainName(message.to));
  if (from && to && from !== to) return `${from} → ${to}`;
  if (from) return from;
  if (to) return `Another bot → ${to}`;
  return "Another bot";
}

/** Body of GET /api/messages. */
export type MessagesResponse =
  | { ok: true; messages: BotMessage[]; fetchedAt: number }
  | { ok: false; error: string; fetchedAt: number };

/** How many lines of a message body a preview shows before Show more. */
export const MESSAGE_PREVIEW_LINES = 3;

/** How far back a message still counts on a card badge: the same 24 hours as Done. */
export const MESSAGE_WINDOW_MS = DONE_WINDOW_MS;

/** The parts of a card the message naming rule reads. */
export type MessageCardRef = Pick<Item, "id" | "owner" | "number">;

/** A copy of the messages newest first. Messages with no usable time go last, in their given order. */
export function sortBotMessages(messages: readonly BotMessage[]): BotMessage[] {
  return [...messages].sort(
    (a, b) => (b.at ?? Number.NEGATIVE_INFINITY) - (a.at ?? Number.NEGATIVE_INFINITY),
  );
}

/** The body broken into lines, for the first-lines preview. An empty body has no lines. */
export function splitMessageLines(body: string): string[] {
  return body === "" ? [] : body.split(/\r?\n/);
}

/**
 * Whether a message at `at` counts in the 24-hour badge window ending at `now`. A future
 * timestamp never counts: the age is capped at now, so a message dated ahead of the clock
 * waits until the clock reaches it.
 */
export function isRecentMessage(at: number | null, now: number): boolean {
  if (at === null) return false;
  const age = now - at;
  return age >= 0 && age <= MESSAGE_WINDOW_MS;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** Whether a bare URL token starts at `i`: a scheme at a token boundary. */
function isBareUrlStart(text: string, i: number): boolean {
  const before = i > 0 ? (text[i - 1] as string) : "";
  if (/[A-Za-z0-9+.-]/.test(before)) return false;
  return URL_SCHEME.test(text.slice(i));
}

/** Whether `ch` ends a bare URL token: whitespace or a prose delimiter a URL cannot carry. */
function isUrlStop(ch: string): boolean {
  return /\s/.test(ch) || ch === "<" || ch === ">" || ch === '"' || ch === "'" || ch === "`";
}

/**
 * Placeholder for masked characters: neither a word character nor whitespace, and not
 * a character any bot name, number, or uid can contain. Masking replaces characters
 * one-for-one with it, same length and same offsets, so no two prose tokens can merge
 * across a masked span, no qualified match can jump one (its whitespace runs cannot
 * cross it), and no uid token gains or loses a character at a mask edge.
 */
const MASK_PLACEHOLDER = "\u0000";

/**
 * Stage 1 of matching: the message masked once, in a single pass over the original text.
 * A Markdown destination is found structurally at `](` and blanked whole to its
 * matching close paren (the walk counts balanced parentheses and consumes backslash
 * pairs, so `\(` and `\)` are escaped literals and a doubled backslash is one escaped
 * backslash after which a parenthesis is real again), spaces inside the destination
 * included. The link text stays, whatever it contains. Outside destinations, bare URL
 * tokens (scheme://... up to whitespace, a prose delimiter, or a bracket boundary `]`,
 * `[`, or an unmatched `(` / `)`; balanced parens and backslash pairs inside the token
 * stay part of it) are blanked the same way. Nothing inside any URL can count as a card
 * reference in any later stage, and every masked character becomes one placeholder.
 */
function maskMessageText(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("](", i)) {
      out += "](";
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        const ch = text[j] as string;
        if (ch === "\\") {
          j = Math.min(j + 2, text.length);
          continue;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
        j += 1;
      }
      // The closer is consumed exactly once: placeholders cover the interior only, and
      // the real closing paren (when the walk found one) is emitted as itself. No span
      // runs past the text end; an unbalanced destination simply ends at the text end.
      const interiorEnd = depth === 0 ? j - 1 : j;
      out += MASK_PLACEHOLDER.repeat(Math.max(0, interiorEnd - (i + 2)));
      if (depth === 0) out += ")";
      i = j;
      continue;
    }
    if (isBareUrlStart(text, i)) {
      let j = i;
      const openers: number[] = [];
      while (j < text.length) {
        const ch = text[j] as string;
        if (ch === "\\") {
          j = Math.min(j + 2, text.length);
          continue;
        }
        if (isUrlStop(ch) || ch === "[" || ch === "]") break;
        if (ch === "(") openers.push(j);
        else if (ch === ")") {
          if (openers.length === 0) break;
          openers.pop();
        }
        j += 1;
      }
      // An opener still unmatched at the token boundary is prose again: the token ends
      // before the first unmatched opener, and it with everything after it reads as
      // ordinary text (a #reference there is a real mention, not URL content).
      if (openers.length > 0) j = openers[0] as number;
      out += MASK_PLACEHOLDER.repeat(j - i);
      i = j;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/**
 * Message text with pull request prose ("PR #54", "Pull request #54") masked in the
 * same same-length way as URLs: one placeholder per character, offsets preserved, so
 * the surrounding tokens can never join across the span and read as a qualified pair.
 * A word glued straight after the PR number ("PR #99itm_1") is inside the mask too,
 * suffix and all. That wording is about a pull request, never a card, and wins over
 * bot-name matching even when a bot is literally named PR. A differently shaped
 * reference to such a bot (for example "PR item:54") carries no `#` right after the
 * word and survives.
 */
function maskPullRequestProse(text: string): string {
  return text.replace(/\b(?:PR|pull\s+request)\s*#\s*\d+[A-Za-z0-9_-]*/gi, (matched) =>
    MASK_PLACEHOLDER.repeat(matched.length),
  );
}

/** Whether `uid` appears in `text` as a whole token, not as a prefix or slice of a longer id. */
function textHasUidToken(text: string, uid: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(uid, from);
    if (at < 0) return false;
    const before = at > 0 ? (text[at - 1] as string) : "";
    const after = text[at + uid.length] ?? "";
    if (!/[A-Za-z0-9_-]/.test(before) && !/[A-Za-z0-9_-]/.test(after)) return true;
    from = at + 1;
  }
}

/**
 * The `owner#number` keys qualified bot-and-number references in the masked text name,
 * among the bot names in `owners`: forms like "Eng-Lead #37", "[Eng-Lead #37](item:37)",
 * "Eng-Lead item:37", and "Eng-Lead item 37". Bot names match without regard to case. All
 * matched spans come back blanked in `rest` by one merged sweep, so the number inside
 * "nova #102" is never re-read as a bare "#102" afterwards.
 */
function qualifiedMessageKeys(
  masked: string,
  owners: readonly string[],
): { keys: Set<string>; rest: string } {
  const keys = new Set<string>();
  const spans: [number, number][] = [];
  // Stage 2: decide every bot's qualified matches against the single masked text,
  // collecting all spans without mutating anything between bots. A bot name glued to a
  // preceding word character is the suffix of another word ("xatlas #101" for atlas),
  // not that bot: it earns no key. Because no span is blanked while deciding, the
  // result cannot depend on the order bots are processed in: overlapping mentions
  // ("atlas #101-bot #202") read the same whichever bot is looked at first.
  for (const owner of owners) {
    const source = `${escapeRegExp(owner)}\\s+(?:#\\s*|item\\b\\s*[:#]?\\s*)(\\d+)`;
    for (const match of masked.matchAll(new RegExp(source, "gi"))) {
      spans.push([match.index, match.index + match[0].length]);
      const before = match.index > 0 ? (masked[match.index - 1] as string) : "";
      if (/[A-Za-z0-9_-]/.test(before)) continue;
      const number = Number(match[1]);
      if (Number.isSafeInteger(number) && number > 0) keys.add(`${owner.toLowerCase()}#${number}`);
    }
  }
  // Stage 3: blank every collected span, accepted or rejected, in one merged pass, so
  // no qualified-shaped number is ever re-read as a standalone bare token afterwards.
  return { keys, rest: blankSpans(masked, spans) };
}

/**
 * The text with every span blanked out in one merged sweep; overlaps merge away. Span
 * characters become placeholders one-for-one (see MASK_PLACEHOLDER), never a single
 * collapsing space, so tokens either side of a span cannot merge or align into a
 * qualified-looking pair across it.
 */
function blankSpans(text: string, spans: readonly (readonly [number, number])[]): string {
  if (!spans.length) return text;
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  let out = "";
  let pos = 0;
  for (const [start, end] of sorted) {
    if (end <= pos) continue;
    const from = Math.max(start, pos);
    out += text.slice(pos, from) + MASK_PLACEHOLDER.repeat(end - from);
    pos = end;
  }
  return out + text.slice(pos);
}

/**
 * The bare numbers in `text`: `#<number>` and `item <number>` / `item:<number>` with no
 * bot attached, each as a whole token. Pull request references ("PR #214", "Pull
 * request #214", "acme/web#214") are prose about a pull request, not this card, and
 * never count here.
 */
function bareMessageNumbers(text: string): Set<number> {
  const cleaned = maskPullRequestProse(text);
  const numbers = new Set<number>();
  for (const match of cleaned.matchAll(/(?:^|[^A-Za-z0-9/])#(\d+)/g)) {
    const number = Number(match[1]);
    if (Number.isSafeInteger(number) && number > 0) numbers.add(number);
  }
  for (const match of cleaned.matchAll(/\bitem\b\s*[:#]?\s*(\d+)/gi)) {
    const number = Number(match[1]);
    if (Number.isSafeInteger(number) && number > 0) numbers.add(number);
  }
  return numbers;
}

/**
 * Which card holds each item number, built once per matching pass: the holder count and
 * the (first) holder's id. A bare number counts only when its count is exactly one.
 */
interface HolderIndex {
  count: number;
  id: string;
}

function buildHolderIndex(items: readonly MessageCardRef[]): Map<number, HolderIndex> {
  const holders = new Map<number, HolderIndex>();
  for (const item of items) {
    if (item.number === null) continue;
    const held = holders.get(item.number);
    if (held) held.count += 1;
    else holders.set(item.number, { count: 1, id: item.id });
  }
  return holders;
}

function isUniqueHolder(
  holders: ReadonlyMap<number, HolderIndex>,
  number: number,
  card: MessageCardRef,
): boolean {
  const held = holders.get(number);
  return held !== undefined && held.count === 1 && held.id === card.id;
}

function structuredRefNamesCard(
  ref: MessageItemRef,
  card: MessageCardRef,
  holders: ReadonlyMap<number, HolderIndex>,
): boolean {
  // When a uid is present it alone decides: one reference can never name two cards, so
  // its number (possibly another bot's) is ignored.
  if (ref.uid !== null) return card.id !== "" && ref.uid === card.id;
  if (
    ref.owner !== null &&
    ref.number !== null &&
    card.number !== null &&
    ref.owner.toLowerCase() === card.owner.toLowerCase() &&
    ref.number === card.number
  )
    return true;
  // A structured reference with only a number is bare: it counts only when the number
  // belongs to exactly one loaded card, this one.
  if (ref.owner === null && ref.number !== null && card.number === ref.number)
    return isUniqueHolder(holders, ref.number, card);
  return false;
}

/**
 * One message parsed once for matching: its destination-stripped text, the qualified
 * bot-and-number keys it carries, and its bare numbers. A batch pass parses each message
 * a single time instead of once per card.
 */
interface AnalyzedMessage {
  message: BotMessage;
  text: string;
  qualifiedKeys: ReadonlySet<string>;
  bareNumbers: ReadonlySet<number>;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();
const EMPTY_NUMBERS: ReadonlySet<number> = new Set();

function analyzeMessage(message: BotMessage, owners: readonly string[]): AnalyzedMessage {
  if (message.itemRefs.length) {
    return { message, text: "", qualifiedKeys: EMPTY_KEYS, bareNumbers: EMPTY_NUMBERS };
  }
  // Stage 1 masks once (link destinations and bare URLs), pull request prose comes out
  // with it, stage 2 decides qualified matches on that masked text, and stage 3 blanks
  // the collected spans once. The UID scan reads the stage 1 masked text, where every
  // original token boundary still stands; bare matching reads the stage 3 result. The
  // protections hold through the mask rather than through later passes.
  const masked = maskPullRequestProse(maskMessageText(`${message.subject}\n${message.body}`));
  const { keys, rest } = qualifiedMessageKeys(masked, owners);
  return { message, text: masked, qualifiedKeys: keys, bareNumbers: bareMessageNumbers(rest) };
}

function analyzedNamesCard(
  analyzed: AnalyzedMessage,
  card: MessageCardRef,
  holders: ReadonlyMap<number, HolderIndex>,
): boolean {
  const { message } = analyzed;
  if (message.itemRefs.length) {
    return message.itemRefs.some((ref) => structuredRefNamesCard(ref, card, holders));
  }
  if (card.id !== "" && textHasUidToken(analyzed.text, card.id)) return true;
  if (card.number === null) return false;
  const key = `${card.owner.toLowerCase()}#${card.number}`;
  if (analyzed.qualifiedKeys.has(key)) return true;
  return analyzed.bareNumbers.has(card.number) && isUniqueHolder(holders, card.number, card);
}

function matchingOwners(items: readonly MessageCardRef[], extra?: string): string[] {
  return [...new Set([...items.map((item) => item.owner), ...(extra ? [extra] : [])])];
}

/**
 * Whether a message names a card. The rule, in order:
 *
 * 1. Structured references first. When the message carries payload item references
 *    (`itemRefs`), they alone decide. A reference with a uid names only the card with
 *    that uid, its number ignored; without a uid it names by owning bot plus number. A
 *    message whose references point elsewhere never names this card, even when its text
 *    mentions this card's bot and number.
 * 2. Otherwise the subject and body text, with Markdown link destinations blanked. The
 *    card's full uid as a whole token names it; a uid prefix inside a longer id does not.
 *    A qualified bot-and-number reference ("Eng-Lead #37", "Eng-Lead item:37") names only
 *    that bot's card, so a reference to another bot's card with the same number never
 *    counts here, and a bot name that is only the suffix of another word does not count
 *    either. A bare "#37" or "item:37" whole token with no bot attached counts only when
 *    exactly one loaded card holds that number and it is this card; numbers repeat
 *    across bots, so an ambiguous bare number names no card. Pull request references in
 *    prose ("PR #37", "Pull request #37") name no card. The sender and recipient handles
 *    never count as bot context: in the real inbox data they are session handles, not
 *    bot names.
 *
 * `allItems` is the full loaded card list, for the bot names and the uniqueness check.
 */
export function messageNamesCard(
  message: BotMessage,
  card: MessageCardRef,
  allItems: readonly MessageCardRef[],
): boolean {
  const owners = matchingOwners(allItems, card.owner);
  return analyzedNamesCard(analyzeMessage(message, owners), card, buildHolderIndex(allItems));
}

/** The messages that name a card, newest first. No time window applies here. */
export function messagesForCard(
  messages: readonly BotMessage[],
  card: MessageCardRef,
  allItems: readonly MessageCardRef[],
): BotMessage[] {
  const owners = matchingOwners(allItems, card.owner);
  const holders = buildHolderIndex(allItems);
  return sortBotMessages(
    messages.filter((message) => analyzedNamesCard(analyzeMessage(message, owners), card, holders)),
  );
}

/** How many messages name a card inside the 24-hour window ending at `now`. */
export function recentMessageCount(
  messages: readonly BotMessage[],
  card: MessageCardRef,
  allItems: readonly MessageCardRef[],
  now: number,
): number {
  const owners = matchingOwners(allItems, card.owner);
  const holders = buildHolderIndex(allItems);
  return messages.filter(
    (message) =>
      isRecentMessage(message.at, now) &&
      analyzedNamesCard(analyzeMessage(message, owners), card, holders),
  ).length;
}

/**
 * Recent naming-message counts for every card in `items`, keyed by item id. Cards with
 * none are absent. Each in-window message is parsed once and the number holders are
 * indexed once, whatever the card count.
 */
export function recentMessageCounts(
  messages: readonly BotMessage[],
  items: readonly MessageCardRef[],
  now: number,
): Map<string, number> {
  const owners = matchingOwners(items);
  const holders = buildHolderIndex(items);
  const analyzed = messages
    .filter((message) => isRecentMessage(message.at, now))
    .map((message) => analyzeMessage(message, owners));
  const counts = new Map<string, number>();
  for (const item of items) {
    let count = 0;
    for (const entry of analyzed) {
      if (analyzedNamesCard(entry, item, holders)) count += 1;
    }
    if (count > 0) counts.set(item.id, count);
  }
  return counts;
}

/** Where the messages panel was opened from: the header button, or a card badge. */
export type MessagePanelOpenSource = "header" | "badge";

/**
 * The card filter a panel opening starts with. Opening from the header always starts
 * unfiltered; opening from a card badge filters to that card.
 */
export function panelFilterForOpen(
  source: MessagePanelOpenSource,
  card: MessageCardRef | null,
): MessageCardRef | null {
  return source === "badge" ? card : null;
}
