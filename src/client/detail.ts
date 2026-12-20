import {
  automationWakeAt,
  type BotMessage,
  type Item,
  itemLabel,
  MESSAGE_PREVIEW_LINES,
  type MessageCardRef,
  type MessagesResponse,
  messagesForCard,
  NO_ACTIVE_WAIT_LABEL,
  NO_DEADLINE_LABEL,
  nextWakeAt,
  type ResolvedDependency,
  splitMessageLines,
  untilLabel,
  type WorkerSummary,
  waitState,
} from "../board";
import type {
  AutomationDetail,
  AutomationResponse,
  DetailLink,
  HistoryEntry,
  ItemDetail,
  ItemDetailResponse,
} from "../detail";
import { type HistoryRow, historyRows, safeHref } from "../detail-view";
import { renderMarkdown } from "../markdown";
import { recordViewedDetail } from "../unseen";
import { answerFeedback, renderAnswerControls } from "./answer";
import {
  type AttachControls,
  dispatchTargetUid,
  filesOf,
  isFieldTarget,
  pasteAttaches,
  renderAttachControls,
  renderAttachments,
} from "./attachment";
import { renderBoardChangeControls, renderPendingBoardChangeLine } from "./board-change";
import { el, icon, renderAvatar, renderCopyButton, setTime } from "./dom";
import {
  type HistoryPagingInfo,
  initialHistoryUrl,
  mergeOlderEntries,
  mergeRefreshedEntries,
  olderHistoryUrl,
  pagingInfoOf,
  scrollTopForAnchor,
} from "./history-paging";
import { ARROW_ICON, CLOSE_ICON, PR_ICON } from "./icons";

type Dialog = HTMLElement & { open: boolean; api: { open: () => unknown } };

/**
 * The dialog elements, looked up on each use rather than captured once at
 * import. In the browser they are the same nodes either way; resolving them
 * per use keeps the module free of import-time element access, so a test
 * file that installs a fresh fake document drives its own elements.
 */
function dialogEl(): Dialog {
  return document.getElementById("detail") as Dialog;
}

function titleEl(): HTMLElement {
  return document.getElementById("detail-title") as HTMLElement;
}

function bodyEl(): HTMLElement {
  return document.getElementById("detail-body") as HTMLElement;
}

function closeEl(): HTMLButtonElement {
  return document.getElementById("detail-close") as HTMLButtonElement;
}

/**
 * Locks the modal while an answer submission is in flight, so it cannot be dismissed
 * mid-send and lose its feedback or draft: the same dismissible=false plus disabled
 * controls pattern as the New card modal.
 */
let detailLocked = false;
function setDetailLocked(locked: boolean) {
  if (detailLocked === locked) return;
  detailLocked = locked;
  closeEl().toggleAttribute("disabled", locked);
  if (locked) dialogEl().setAttribute("dismissible", "false");
  else dialogEl().removeAttribute("dismissible");
}

/** The item the modal shows. A newer open makes older replies stale. */
let current: string | null = null;

/**
 * Older-history paging for the open detail: the cursor from the newest page reply
 * while older events remain. Null for a full-history reply (no paging fields), the
 * read-only decisions path, and every closed or failed detail. One click loads one
 * page; the state object itself is the guard, so a click finishing after a switch
 * away and back lands nowhere.
 */
interface HistoryPagingState extends HistoryPagingInfo {
  itemId: string;
  loading: boolean;
  failed: boolean;
}

let historyPaging: HistoryPagingState | null = null;

/** History entries loaded so far for the open item, oldest first, as replies carry them. */
let loadedHistory: HistoryEntry[] = [];

/** Replaces the paging state from a detail reply, or clears it for a full-history reply. */
function setHistoryPaging(itemId: string, info: HistoryPagingInfo | null) {
  historyPaging =
    info === null
      ? null
      : {
          itemId,
          hasMore: info.hasMore,
          nextCursor: info.nextCursor,
          loading: false,
          failed: false,
        };
}

/** The open detail's attach controls, set by each render; paste and drop attach through it. */
let attachControls: AttachControls | null = null;

/** Drop overlay over the open detail, shown only while files drag over the modal. */
let dropOverlay: HTMLElement | null = null;
let dragDepth = 0;

function hasFiles(event: DragEvent): boolean {
  return [...(event.dataTransfer?.types ?? [])].includes("Files");
}

function hideDropOverlay() {
  dragDepth = 0;
  if (dropOverlay) dropOverlay.hidden = true;
}

/** Detaches and drops the current attach controls, so their picker can start nothing. */
function clearAttachControls() {
  attachControls?.detach();
  attachControls = null;
}

/**
 * The controls paste and drop may dispatch to right now: only the ones rendered for the
 * item that is still open. Dispatch reads the binding at event time, never a uid captured
 * at render, so input landing during a switch to another card attaches nowhere.
 */
function liveAttachControls(): AttachControls | null {
  return dispatchTargetUid(current, attachControls?.itemId ?? null) === null
    ? null
    : attachControls;
}

let attachWired = false;

/**
 * Wires paste and drag-and-drop attaching once, on the first open: importing this module
 * stays free of listeners and overlay nodes, like the comment-resize wiring. Paste
 * attaches only into the open detail, and never into a field (the answer text box
 * included): the paste then belongs to that field. The decision itself is pure and
 * tested. Dropping files anywhere but the open detail does nothing: every handler
 * checks the modal first, and the overlay stays inside it.
 */
function wireAttachInput() {
  if (attachWired) return;
  attachWired = true;
  dropOverlay = el("div", { className: "drop-overlay", hidden: true }, ["Drop files to attach"]);
  (dialogEl().querySelector("ui-dialog-content") ?? dialogEl()).append(dropOverlay);
  document.addEventListener("paste", (event) => {
    const files = filesOf(event.clipboardData);
    if (
      !pasteAttaches({
        modalOpen: dialogEl().open,
        inField: isFieldTarget(event.target),
        fileCount: files.length,
      })
    ) {
      return;
    }
    const controls = liveAttachControls();
    if (!controls || controls.isBusy()) return;
    event.preventDefault();
    void controls.attach(files);
  });
  // Drag and drop attach only on the dialog content. The backdrop keeps its normal
  // behavior (a click there closes): its handlers only stop the browser navigating
  // to a dropped file and clear the overlay, and never attach.
  const content = (dialogEl().querySelector("ui-dialog-content") ?? dialogEl()) as HTMLElement;
  content.addEventListener("dragenter", (event) => {
    if (!dialogEl().open || !hasFiles(event)) return;
    event.preventDefault();
    dragDepth++;
    if (dropOverlay) dropOverlay.hidden = false;
  });
  content.addEventListener("dragover", (event) => {
    if (!dialogEl().open || !hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    if (dropOverlay) dropOverlay.hidden = false;
  });
  content.addEventListener("dragleave", () => {
    if (!dialogEl().open) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && dropOverlay) dropOverlay.hidden = true;
  });
  content.addEventListener("drop", (event) => {
    if (!dialogEl().open) return;
    event.preventDefault();
    hideDropOverlay();
    const files = filesOf(event.dataTransfer);
    const controls = liveAttachControls();
    if (files.length && controls && !controls.isBusy()) {
      void controls.attach(files);
    }
  });
  dialogEl().addEventListener("dragover", (event) => {
    if (dialogEl().open && hasFiles(event)) event.preventDefault();
  });
  dialogEl().addEventListener("drop", (event) => {
    if (!dialogEl().open) return;
    event.preventDefault();
    hideDropOverlay();
  });
}

function arrow(): HTMLElement {
  return icon(ARROW_ICON, "assign-arrow", "sm");
}

function time(ms: number | null): HTMLElement {
  const node = document.createElement("time");
  setTime(node, ms);
  return node;
}

function markdown(className: string, text: string): HTMLElement {
  const node = el("div", { className: `${className} markdown` });
  node.innerHTML = renderMarkdown(text);
  return node;
}

function section(title: string, children: (Node | string)[]): HTMLElement {
  return el("section", { className: "detail-section" }, [
    el("h3", { className: "detail-heading" }, [title]),
    ...children,
  ]);
}

function link(url: string | null, children: (Node | string)[]): HTMLElement {
  const href = safeHref(url);
  if (!href) return el("span", {}, children);
  return el("a", { href, target: "_blank", rel: "noopener noreferrer" }, [
    ...children,
    el("span", { className: "sr-only" }, [" (opens in a new tab)"]),
  ]);
}

function summary(
  status: string,
  key: string,
  owner: string,
  number: number | null,
  assignee: string | null,
  at: number | null,
) {
  const row = el("div", { className: "detail-meta" }, [
    el("span", { className: "status-pill", dataset: { status: key } }, [status]),
    renderAvatar(owner),
    el("span", { className: "owner" }, [owner]),
  ]);
  const label = itemLabel({ owner, number });
  if (label) {
    row.append(el("span", { className: "item-id" }, [label]), renderCopyButton(label));
  }
  if (assignee) {
    row.append(
      arrow(),
      el("span", { className: "assignee" }, [
        el("span", { className: "sr-only" }, ["assigned to "]),
        assignee,
      ]),
    );
  }
  row.append(time(at));
  return row;
}

const outcomeLabel = (status: string) => status.replaceAll("_", " ");

/** A final report longer than this starts clamped, with its full text behind the toggle. */
const REPORT_CLAMP_CHARS = 300;

function workerRow(item: ItemDetail, worker: WorkerSummary): HTMLElement {
  const identity =
    worker.state === "self"
      ? `${item.owner} itself`
      : (worker.title ?? worker.agent ?? worker.dispatchId ?? "Worker");
  const row = el("li", { className: `worker-row is-${worker.state}` });
  const head = el("div", { className: "worker-head" }, [
    el("span", { className: "worker-name" }, [identity]),
    el("span", { className: "tag worker-state" }, [worker.stateLabel]),
  ]);
  if (worker.dispatchId) {
    head.append(el("span", { className: "worker-dispatch" }, [worker.dispatchId]));
  }
  row.append(head);
  const times: (Node | string)[] = [];
  if (worker.startedAt !== null) times.push("Started ", time(worker.startedAt));
  if (worker.settledAt !== null) {
    if (times.length) times.push(" · ");
    times.push("Finished ", time(worker.settledAt));
  }
  if (times.length) row.append(el("p", { className: "worker-times" }, times));
  if (worker.state === "self") {
    row.append(
      el("p", { className: "worker-self" }, [
        `No dispatched worker — ${item.owner} is doing this item itself.`,
      ]),
    );
  }
  if (worker.note) {
    const noteLine = el("p", { className: "worker-note-line" }, [worker.note]);
    if (worker.noteAt !== null) noteLine.append(" · ", time(worker.noteAt));
    row.append(noteLine);
  }
  if (worker.state === "failed") {
    row.append(
      el("p", { className: "worker-failure" }, [
        worker.reason ?? "This worker stopped before finishing.",
      ]),
    );
  }
  if (worker.state === "unknown") {
    row.append(
      el("p", { className: "worker-unknown" }, [
        "State unknown — the board could not tell how this worker ended.",
      ]),
    );
  }
  if (worker.reportSubject || worker.reportBody) {
    if (worker.reportSubject) {
      row.append(el("p", { className: "worker-report-subject" }, [worker.reportSubject]));
    }
    if (worker.reportBody) {
      const body = el("p", { className: "worker-report" }, [worker.reportBody]);
      row.append(body);
      if (worker.reportBody.length > REPORT_CLAMP_CHARS) {
        body.classList.add("is-clamped");
        const toggle = el("button", { type: "button", className: "worker-report-toggle" }, [
          "Show more",
        ]);
        toggle.setAttribute("aria-expanded", "false");
        toggle.addEventListener("click", () => {
          const clamped = body.classList.toggle("is-clamped");
          toggle.setAttribute("aria-expanded", String(!clamped));
          toggle.textContent = clamped ? "Show more" : "Show less";
        });
        row.append(toggle);
      }
    }
  }
  return row;
}

/** The Workers section: each linked worker once, by latest dispatch. Absent when none link. */
function workersSection(item: ItemDetail): HTMLElement | null {
  const workers = item.workers ?? [];
  if (!workers.length) return null;
  const built = section("Workers", [
    el(
      "ul",
      { className: "workers-list" },
      workers.map((worker) => workerRow(item, worker)),
    ),
  ]);
  built.classList.add("workers-section");
  return built;
}

/** True while a running worker could still gain its note from the background enrichment. */
function workersPending(item: ItemDetail): boolean {
  return (item.workers ?? []).some((worker) => worker.state === "running" && worker.note === null);
}

const WORKER_REFRESH_ATTEMPTS = 6;
const WORKER_REFRESH_MS = 3_000;

/**
 * Re-reads the open item until its workers settle, swapping only the Workers section when
 * the background enrichment lands (the same late-insertion shape as the messages column):
 * existing nodes stay put, so scroll, answer drafts, and focus survive; focus inside the
 * old section is put back on the matching control in the new one. Switching cards or
 * closing the modal makes every later reply stale.
 */
async function refreshWorkersWhenLanded(id: string): Promise<void> {
  for (let attempt = 0; attempt < WORKER_REFRESH_ATTEMPTS; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, WORKER_REFRESH_MS));
    if (current !== id) return;
    let item: ItemDetail | null = null;
    try {
      const response = await fetch(`/api/items/${encodeURIComponent(id)}`, { cache: "no-store" });
      const body = (await response.json().catch(() => null)) as ItemDetailResponse | null;
      if (body?.ok) item = body.item;
    } catch {
      item = null;
    }
    if (current !== id || item === null) return;
    const existing = bodyEl().querySelector(".workers-section");
    const rebuilt = workersSection(item);
    if (existing && rebuilt) {
      const active = document.activeElement as HTMLElement | null;
      const focusInside = active !== null && existing.contains(active);
      const buttons = existing.querySelectorAll("button");
      const focusIndex = focusInside ? [...buttons].indexOf(active as HTMLButtonElement) : -1;
      existing.replaceWith(rebuilt);
      if (focusIndex >= 0) {
        const next = rebuilt.querySelectorAll("button")[focusIndex];
        next?.focus({ preventScroll: true });
      }
    } else if (rebuilt && !existing) {
      bodyEl().append(rebuilt);
    } else if (!rebuilt) {
      existing?.remove();
    }
    if (!workersPending(item)) return;
  }
}

function automationRunRow(run: AutomationDetail["runs"][number]): HTMLElement {
  const row = el("li", {}, [outcomeLabel(run.status)]);
  if (run.at !== null) row.append(" · ", time(run.at));
  if (run.error) row.append(el("span", { className: "automation-run-error" }, [` — ${run.error}`]));
  return row;
}

function automationPanel(detail: AutomationDetail): Node[] {
  const info = detail.automation;
  const schedule = el("p", { className: "automation-line" }, [
    el("span", { className: "automation-key" }, ["Schedule"]),
    info.schedule ?? "Not scheduled",
  ]);
  if (info.enabled !== null) {
    schedule.append(el("span", { className: "tag" }, [info.enabled ? "Active" : "Paused"]));
  }
  const parts: Node[] = [schedule];
  if (!detail.runs.length) {
    parts.push(el("p", { className: "automation-state" }, ["No runs yet."]));
    return parts;
  }
  const latest = detail.runs[0] as AutomationDetail["runs"][number];
  const latestLine = el("p", { className: "automation-line" }, [
    el("strong", {}, ["Latest run:"]),
    outcomeLabel(latest.status),
  ]);
  if (latest.at !== null) latestLine.append(" · ", time(latest.at));
  parts.push(latestLine);
  if (latest.error) {
    parts.push(el("p", { className: "automation-failure" }, [latest.error]));
  }
  if (detail.runs.length > 1) {
    parts.push(
      el(
        "ul",
        { className: "automation-runs" },
        detail.runs.slice(1).map((run) => automationRunRow(run)),
      ),
    );
  }
  return parts;
}

/**
 * One linked automation: its name and state, with a control that loads its runs only when
 * expanded. Opening the details never fetches this; a missing automation and one with no
 * runs each get their own plain line.
 */
function automationRow(itemId: string, entry: DetailLink & { automationId: string }): HTMLElement {
  const id = entry.automationId;
  const mode = el("span", { className: "automation-mode" }, ["Show runs"]);
  const toggle = el("button", { type: "button", className: "automation-toggle" }, [
    el("span", { className: "automation-name" }, [entry.label]),
    ...(entry.state ? [el("span", { className: "tag" }, [entry.state])] : []),
    mode,
  ]);
  toggle.setAttribute("aria-expanded", "false");
  const panel = el("div", { className: "automation-panel" });
  panel.hidden = true;
  let loaded = false;
  let loading = false;
  toggle.addEventListener("click", async () => {
    const expanding = panel.hidden;
    panel.hidden = !expanding;
    toggle.setAttribute("aria-expanded", String(expanding));
    mode.textContent = expanding ? "Hide runs" : "Show runs";
    if (!expanding || loaded || loading) return;
    loading = true;
    toggle.disabled = true;
    panel.replaceChildren(el("p", { className: "automation-state" }, ["Loading"]));
    const fail = () =>
      panel.replaceChildren(
        el("p", { className: "automation-state automation-error", role: "alert" }, [
          "Could not load the automation.",
        ]),
      );
    try {
      const response = await fetch(`/api/automations/${encodeURIComponent(id)}`, {
        cache: "no-store",
      });
      const body = (await response.json().catch(() => null)) as AutomationResponse | null;
      if (current !== itemId) return;
      if (body?.ok) {
        loaded = true;
        panel.replaceChildren(...automationPanel(body.detail));
      } else if (body !== null && !body.ok && body.code === "not_found") {
        loaded = true;
        panel.replaceChildren(
          el("p", { className: "automation-state" }, ["Automation not found."]),
        );
      } else {
        fail();
      }
    } catch {
      if (current === itemId) fail();
    } finally {
      loading = false;
      toggle.disabled = false;
    }
  });
  return el("li", { className: "automation" }, [toggle, panel]);
}

/** Rendered lines a history comment may show before it starts clamped. */
export const COMMENT_MAX_LINES = 3;

/** Slack past the clamp height, so sub-pixel rounding on a comment that exactly fills it still reads as short. */
const CLAMP_TOLERANCE_PX = 2;

/**
 * Whether rendered comment content is taller than the clamp allows. Heights are
 * measured ones: a wrapped paragraph counts by the lines it renders to, never
 * by the newlines in its source text.
 */
export function commentIsLong(contentHeightPx: number, lineHeightPx: number): boolean {
  if (!Number.isFinite(contentHeightPx) || !Number.isFinite(lineHeightPx) || lineHeightPx <= 0)
    return false;
  return contentHeightPx > COMMENT_MAX_LINES * lineHeightPx + CLAMP_TOLERANCE_PX;
}

export function commentToggleLabel(expanded: boolean): string {
  return expanded ? "Show less" : "Show more";
}

/** The session store key for one comment's expanded state: item and event together, so ids that share text never collide. */
export function commentKey(itemId: string, rowId: string): string {
  return `${itemId}\n${rowId}`;
}

/**
 * Expanded state per comment, kept for the session outside the DOM. A history
 * re-render (a fresh load of the same details) reads the same store, so an
 * expanded comment stays expanded and a clamped one stays clamped.
 */
const expandedComments = new Map<string, boolean>();

export function isCommentExpanded(itemId: string, rowId: string): boolean {
  return expandedComments.get(commentKey(itemId, rowId)) === true;
}

export function setCommentExpanded(itemId: string, rowId: string, expanded: boolean) {
  expandedComments.set(commentKey(itemId, rowId), expanded);
}

function commentBodyId(itemId: string, rowId: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "_");
  return `comment-${clean(itemId)}-${clean(rowId)}`;
}

const FALLBACK_LINE_HEIGHT = 1.45;

/**
 * One history row. A comment carries its full rendered markup plus a toggle
 * that starts hidden: measuring after insertion decides whether the comment
 * is long enough to clamp, and only then shows the toggle. Short comments
 * and plain events render exactly as before, with no control.
 */
function historyRow(itemId: string, row: HistoryRow): HTMLElement {
  const text = markdown("event-text", row.text);
  const li = el("li", { className: row.isComment ? "event is-comment" : "event" }, [
    el("div", { className: "event-head" }, [
      el("span", { className: "event-who" }, [row.who]),
      time(row.at),
    ]),
    text,
  ]);
  if (!row.isComment) return li;
  const bodyId = commentBodyId(itemId, row.id);
  text.id = bodyId;
  const expanded = isCommentExpanded(itemId, row.id);
  const toggle = el("button", { type: "button", className: "comment-toggle" }, [
    commentToggleLabel(expanded),
  ]);
  toggle.setAttribute("aria-expanded", String(expanded));
  toggle.setAttribute("aria-controls", bodyId);
  toggle.hidden = true;
  toggle.addEventListener("click", () => {
    const next = !isCommentExpanded(itemId, row.id);
    setCommentExpanded(itemId, row.id, next);
    text.classList.toggle("is-clamped", !next);
    toggle.setAttribute("aria-expanded", String(next));
    toggle.textContent = commentToggleLabel(next);
  });
  li.append(toggle);
  return li;
}

/**
 * Applies the clamp to each long comment in the open details, from measured
 * heights. Runs synchronously right after the history is inserted (and again
 * after a resize), before the next paint: every comment is first unclamped so
 * its own clamped height never decides its state, then long ones take the
 * clamp unless the session store holds them expanded.
 */
function measureComments() {
  const toggles = bodyEl().querySelectorAll<HTMLButtonElement>(".comment-toggle");
  if (!toggles.length) return;
  for (const toggle of toggles) toggle.previousElementSibling?.classList.remove("is-clamped");
  for (const toggle of toggles) {
    const text = toggle.previousElementSibling;
    if (!(text instanceof HTMLElement)) continue;
    const style = getComputedStyle(text);
    const declared = Number.parseFloat(style.lineHeight);
    const fontSize = Number.parseFloat(style.fontSize);
    const lineHeightPx =
      Number.isFinite(declared) && declared > 0 ? declared : fontSize * FALLBACK_LINE_HEIGHT;
    if (!commentIsLong(text.scrollHeight, lineHeightPx)) {
      toggle.hidden = true;
      continue;
    }
    toggle.hidden = false;
    const expanded = toggle.getAttribute("aria-expanded") === "true";
    text.classList.toggle("is-clamped", !expanded);
  }
}

/** Detail messages showing every line instead of the first few, by message id. */
const expandedDetailMessages = new Set<string>();

/** One bot message naming this card, in the details right column: route, subject, first lines. */
function detailMessageRow(message: BotMessage): HTMLElement {
  const full = expandedDetailMessages.has(message.id);
  const lines = splitMessageLines(message.body);
  const text = el("p", { className: "message-text" }, [
    (full ? lines : lines.slice(0, MESSAGE_PREVIEW_LINES)).join("\n"),
  ]);
  const li = el("li", { className: "detail-message" }, [
    el("div", { className: "event-head" }, [
      el("span", { className: "event-who" }, [
        message.to ? `${message.from} → ${message.to}` : message.from,
      ]),
      time(message.at),
    ]),
    el("p", { className: "detail-message-subject" }, [message.subject]),
    text,
  ]);
  if (lines.length > MESSAGE_PREVIEW_LINES) {
    const toggle = el(
      "button",
      { type: "button", className: "message-toggle", ariaExpanded: String(full) },
      [full ? "Show less" : "Show more"],
    );
    toggle.addEventListener("click", () => {
      const next = !expandedDetailMessages.has(message.id);
      if (next) expandedDetailMessages.add(message.id);
      else expandedDetailMessages.delete(message.id);
      text.textContent = (next ? lines : lines.slice(0, MESSAGE_PREVIEW_LINES)).join("\n");
      toggle.setAttribute("aria-expanded", String(next));
      toggle.textContent = next ? "Show less" : "Show more";
    });
    li.append(toggle);
  }
  return li;
}

/** Widens the dialog while the two-column layout (details plus card messages) is shown. */
function setDetailWide(wide: boolean) {
  dialogEl().querySelector('[data-slot="dialog-content"]')?.classList.toggle("detail-wide", wide);
}

let resizeWired = false;
let measureFrame: number | null = null;

function scheduleMeasure() {
  if (measureFrame !== null) return;
  measureFrame = requestAnimationFrame(() => {
    measureFrame = null;
    measureComments();
  });
}

/** Re-measures clamped comments on window resize, wired once the details first load. */
function wireCommentResize() {
  if (resizeWired) return;
  resizeWired = true;
  window.addEventListener("resize", scheduleMeasure);
}

/** A next-wake time that the board ticker keeps reading as "in ...", with its absolute time on hover. */
function wakeTime(at: number): HTMLElement {
  const node = time(at);
  node.classList.add("wait-wake");
  node.textContent = untilLabel(at, Date.now());
  return node;
}

/**
 * What will end the item's wait: the note, when it started, each linked automation's
 * state and next wake when known, and the same three-state wording as the card.
 * Automation runs stay on demand through the Automations section below.
 */
function waitSection(item: ItemDetail): HTMLElement | null {
  const wait = item.wait;
  const previouslyWaited = item.history.some((entry) => entry.kind === "wait_ended");
  if (!wait && item.status !== "waiting" && !previouslyWaited) return null;
  const children: Node[] = [];
  if (wait?.text) {
    children.push(el("p", { className: "detail-text wait-note" }, [wait.text]));
  }
  const stateParts: (Node | string)[] = [];
  if (wait?.startedAt) stateParts.push("Started ", time(wait.startedAt));
  const state = waitState(wait);
  if (stateParts.length) stateParts.push(" · ");
  if (state === "known_wake") {
    stateParts.push("Next wake ", wakeTime(nextWakeAt(wait) as number));
  } else if (state === "no_deadline") {
    stateParts.push(NO_DEADLINE_LABEL);
  } else {
    stateParts.push(NO_ACTIVE_WAIT_LABEL);
  }
  children.push(el("p", { className: "wait-line" }, stateParts));
  if (wait?.automations.length) {
    const rows = wait.automations.map((automation) => {
      const row = el("li", { className: "detail-row wait-automation" }, [
        el("span", { className: "automation-name" }, [automation.name ?? "Automation"]),
      ]);
      if (automation.active !== null) {
        row.append(el("span", { className: "tag" }, [automation.active ? "Active" : "Paused"]));
      }
      const wakeAt = automationWakeAt(automation);
      if (wakeAt !== null) {
        row.append(el("span", { className: "wait-line" }, ["Next wake ", wakeTime(wakeAt)]));
      }
      return row;
    });
    children.push(el("ul", { className: "detail-list wait-list" }, rows));
  }
  return section("Wait", children);
}

/** The right column holding this card's bot messages. */
function messagesAside(cardMessages: readonly BotMessage[]): HTMLElement {
  return el("aside", { className: "detail-messages" }, [
    section("Messages", [
      el("ul", { className: "detail-message-list" }, cardMessages.map(detailMessageRow)),
    ]),
  ]);
}

/**
 * Moves the painted details into the left column and adds the messages column beside
 * them once the messages read lands. The existing nodes move as they are, so an answer
 * draft, attach controls, and comment clamp state in the open details survive the
 * widening. Moving nodes drops focus from the focused field, so the focused element
 * and its selection are put back after the move. A failed or empty read leaves the
 * single column exactly as painted.
 */
function insertMessagesColumn(matched: readonly BotMessage[]) {
  if (!matched.length || bodyEl().querySelector(".detail-messages")) return;
  const active = document.activeElement as HTMLElement | null;
  const restoreFocus = active !== null && bodyEl().contains(active) ? active : null;
  const tag = restoreFocus?.tagName;
  const field =
    tag === "INPUT" || tag === "TEXTAREA"
      ? (restoreFocus as HTMLInputElement | HTMLTextAreaElement)
      : null;
  const selection =
    field !== null ? { start: field.selectionStart, end: field.selectionEnd } : null;
  const main = el("div", { className: "detail-main" });
  main.append(...bodyEl().childNodes);
  bodyEl().replaceChildren(
    el("div", { className: "detail-layout" }, [main, messagesAside(matched)]),
  );
  setDetailWide(true);
  if (restoreFocus !== null) {
    restoreFocus.focus({ preventScroll: true });
    if (field !== null && selection !== null) {
      try {
        field.setSelectionRange(selection.start, selection.end);
      } catch {
        // Some input types reject selection ranges; focus and value are already back.
      }
    }
  }
  measureComments();
}

function renderDetail(
  item: ItemDetail,
  onAnswered?: () => void,
  onUncertain?: () => void,
  onOpenItem?: (prerequisite: ResolvedDependency) => void,
  readOnly = false,
  cardMessages: readonly BotMessage[] = [],
  paging: HistoryPagingInfo | null = null,
  changeBots: readonly string[] | null = null,
): Node[] {
  const parts: Node[] = [
    summary(item.statusLabel, item.status, item.owner, item.number, item.assignee, item.changedAt),
  ];
  if (item.closeNote) {
    parts.push(el("p", { className: "detail-close-note" }, [`Close note: ${item.closeNote}`]));
  }
  if (!readOnly) {
    // The status and owning-bot fields, with prompts and refusals in the same
    // place. They start on the loaded values and change nothing themselves:
    // the summary above keeps the server state until a reload shows the move.
    const controls = renderBoardChangeControls({
      subject: { id: item.id, status: item.status, owner: item.owner, version: item.version },
      bots: changeBots ?? [item.owner],
      // The loaded detail version when it carries one, else one fresh read at
      // send time; the server refuses when the version has moved since.
      resolveVersion: async () => {
        if (item.version !== null && Number.isSafeInteger(item.version) && item.version > 0) {
          return item.version;
        }
        try {
          const response = await fetch(`/api/items/${encodeURIComponent(item.id)}`, {
            cache: "no-store",
          });
          const body = (await response.json().catch(() => null)) as ItemDetailResponse | null;
          return body?.ok ? body.item.version : null;
        } catch {
          return null;
        }
      },
      onPending: () => onAnswered?.(),
      onRefused: () => onAnswered?.(),
      onSendingChange: (sending) => setDetailLocked(sending),
    });
    parts.push(controls.root);
  } else {
    const pendingLine = renderPendingBoardChangeLine(item.id);
    if (pendingLine) parts.push(pendingLine);
  }
  if (
    !readOnly &&
    (answerFeedback(item.id) || (item.status === "needs_you" && item.questions.length > 0))
  ) {
    parts.push(
      renderAnswerControls({
        itemId: item.id,
        questions: item.status === "needs_you" ? item.questions : [],
        onSent: () => onAnswered?.(),
        onUncertain: () => onUncertain?.(),
        onSendingChange: (sending) => setDetailLocked(sending),
      }),
    );
  }
  if (!readOnly) {
    const controls = renderAttachControls({
      itemId: item.id,
      onAttached: () => refreshHistory(item.id, onAnswered),
      // A batch started for this item reports only while this item is still the open one
      // and these are still its live controls; a switch makes its completion stale.
      isCurrent: () => current === item.id && attachControls?.itemId === item.id,
    });
    clearAttachControls();
    attachControls = controls;
    parts.push(controls.root);
  }
  if (item.doneMeans) {
    parts.push(section("Done means", [markdown("detail-text", item.doneMeans)]));
  }
  if (item.description) {
    parts.push(section("Description", [markdown("detail-text", item.description)]));
  }
  const wait = waitSection(item);
  if (wait) parts.push(wait);
  const dependencies = item.dependencies;
  if (
    dependencies &&
    (dependencies.prerequisites.length || dependencies.loop || dependencies.invalid)
  ) {
    const chain: Node[] = [];
    if (dependencies.loop) {
      chain.push(el("p", { className: "dependency-loop" }, ["Dependency loop."]));
    }
    if (dependencies.invalid) {
      chain.push(el("p", { className: "dependency-invalid" }, ["Malformed Depends on line."]));
    }
    if (dependencies.prerequisites.length) {
      const rows = dependencies.prerequisites.map((prerequisite) => {
        const row = el("li", { className: "detail-row dependency-row" });
        if (prerequisite.itemId && onOpenItem) {
          const button = el("button", { type: "button", className: "dependency-link" }, [
            prerequisite.label,
          ]);
          button.addEventListener("click", () => onOpenItem(prerequisite));
          row.append(button);
        } else {
          row.append(el("span", {}, [prerequisite.label]));
        }
        row.append(
          el("span", { className: "tag" }, [
            prerequisite.missing ? "Missing" : (prerequisite.statusLabel ?? "Unknown"),
          ]),
        );
        if (prerequisite.title) {
          row.append(el("span", { className: "detail-row-text" }, [prerequisite.title]));
        }
        return row;
      });
      chain.push(el("ul", { className: "detail-list" }, rows));
    }
    parts.push(section("Depends on", chain));
  }
  const workers = workersSection(item);
  if (workers) parts.push(workers);
  if (item.prs.length) {
    const rows = item.prs.map((pr) => {
      const prIcon = icon(PR_ICON, "pr-icon", "sm");
      const row = el("li", { className: "detail-row" }, [
        link(pr.url, [prIcon, pr.number ? `PR #${pr.number}` : "Pull request"]),
      ]);
      if (pr.state) row.append(el("span", { className: "tag" }, [pr.state]));
      if (pr.title) row.append(el("span", { className: "detail-row-text" }, [pr.title]));
      return row;
    });
    parts.push(section("Pull requests", [el("ul", { className: "detail-list" }, rows)]));
  }
  const automations = item.links.filter(
    (entry): entry is DetailLink & { automationId: string } =>
      entry.kind === "automation" && entry.automationId !== null,
  );
  const plainLinks = item.links.filter(
    (entry) => !(entry.kind === "automation" && entry.automationId !== null),
  );
  if (plainLinks.length) {
    const rows = plainLinks.map((entry) => {
      const row = el("li", { className: "detail-row" }, [
        link(entry.url, [entry.label]),
        el("span", { className: "tag" }, [entry.kind]),
      ]);
      if (entry.state) row.append(el("span", { className: "detail-row-text" }, [entry.state]));
      return row;
    });
    parts.push(section("Links", [el("ul", { className: "detail-list" }, rows)]));
  }
  if (automations.length) {
    parts.push(
      section("Automations", [
        el(
          "ul",
          { className: "detail-list automation-list" },
          automations.map((entry) => automationRow(item.id, entry)),
        ),
      ]),
    );
  }
  const history = historySection(item, paging);
  if (history) parts.push(history);
  if (cardMessages.length) {
    // Details and history stay left; this card's bot messages take the right column.
    // On narrow screens the two stack, messages below the history.
    const main = el("div", { className: "detail-main" }, parts);
    return [el("div", { className: "detail-layout" }, [main, messagesAside(cardMessages)])];
  }
  return parts;
}

/**
 * The rows for a set of history events, newest first: each event as built by historyRow,
 * with a comment's attachments appended under it (after its toggle, so the toggle stays
 * directly after the comment text it measures). This is the one row path for every event:
 * the History section builds its first load through it, and events that arrive later in
 * older pages render through it too, so an attachment renders the same way however its
 * event got here. Events without attachments get no attachment block. Each row also
 * carries its event id, so a page merge can anchor the scroll position on the event
 * being read.
 */
export function historyEventRows(itemId: string, entries: readonly HistoryEntry[]): HTMLElement[] {
  return historyRows(entries).map((row) => {
    const entry = historyRow(itemId, row);
    entry.dataset.eventId = row.id;
    if (row.attachments.length) entry.append(renderAttachments(itemId, row.attachments));
    return entry;
  });
}

interface LoadOlderAffordance {
  root: HTMLElement;
  button: HTMLButtonElement;
  error: HTMLElement;
}

/** The "Load older" control and its error line, at the top of the History section. */
function loadOlderAffordance(itemId: string): HTMLElement {
  const button = el(
    "button",
    { type: "button", className: "button-secondary history-load-older-button" },
    ["Load older"],
  );
  button.addEventListener("click", () => {
    void loadOlderHistory(itemId);
  });
  const error = el("p", { className: "history-load-error", role: "alert" }, [
    "Could not load older history.",
  ]);
  error.hidden = true;
  return el("div", { className: "history-load-older" }, [button, error]);
}

function findLoadOlderAffordance(section: HTMLElement): LoadOlderAffordance | null {
  const root = section.querySelector<HTMLElement>(".history-load-older");
  const button = section.querySelector<HTMLButtonElement>(".history-load-older-button");
  const error = section.querySelector<HTMLElement>(".history-load-error");
  return root && button && error ? { root, button, error } : null;
}

/** The affordance in its loading, ready, or failed (retry) state. */
function paintLoadOlderAffordance(
  affordance: LoadOlderAffordance,
  state: "loading" | "ready" | "failed",
) {
  affordance.button.disabled = state === "loading";
  affordance.button.textContent =
    state === "loading" ? "Loading older…" : state === "failed" ? "Retry" : "Load older";
  affordance.error.hidden = state !== "failed";
}

/** Where the reader sits: the first history row in view, its event, and its place in the scrolled content. */
interface ScrollAnchor {
  scrollTop: number;
  eventId: string;
  offset: number;
}

function captureScrollAnchor(scope: HTMLElement): ScrollAnchor | null {
  try {
    const containerTop = bodyEl().getBoundingClientRect().top;
    const scrollTop = bodyEl().scrollTop || 0;
    for (const row of scope.querySelectorAll<HTMLElement>(".event")) {
      if (row.getBoundingClientRect().bottom > containerTop) {
        const eventId = row.dataset.eventId ?? "";
        return eventId
          ? {
              scrollTop,
              eventId,
              offset: row.getBoundingClientRect().top - containerTop + scrollTop,
            }
          : null;
      }
    }
    return null;
  } catch {
    // No readable layout: the merge still loads, it just keeps the browser's position.
    return null;
  }
}

/** Puts the viewport back on the anchor event after rows were inserted or measured. */
function restoreScrollAnchor(scope: HTMLElement, anchor: ScrollAnchor | null) {
  if (!anchor) return;
  try {
    for (const row of scope.querySelectorAll<HTMLElement>(".event")) {
      if (row.dataset.eventId !== anchor.eventId) continue;
      const offset =
        row.getBoundingClientRect().top - bodyEl().getBoundingClientRect().top + bodyEl().scrollTop;
      bodyEl().scrollTop = scrollTopForAnchor(anchor.scrollTop, anchor.offset, offset);
      return;
    }
  } catch {
    // The anchor row is gone or unmeasurable; loaded history stays readable either way.
  }
}

/**
 * Loads the next older page into the open history, one page per click. Existing rows
 * stay in place: new rows extend the oldest end of the newest-first list, entries
 * already loaded never enter twice, and the scroll anchor is restored after the
 * merge so the viewport stays on the event being read. A failed fetch changes no
 * history, keeps the affordance as a retry, and restores the anchor. A 400 means
 * the cursor event is gone: the affordance clears and the loaded history stays.
 */
async function loadOlderHistory(itemId: string) {
  const paging = historyPaging;
  if (
    !paging ||
    paging.itemId !== itemId ||
    paging.loading ||
    !paging.hasMore ||
    !paging.nextCursor
  ) {
    return;
  }
  const section = bodyEl().querySelector<HTMLElement>(".history-section");
  const affordance = section ? findLoadOlderAffordance(section) : null;
  if (!section || !affordance) return;
  const cursor = paging.nextCursor;
  const hadFocus = document.activeElement === affordance.button;
  paging.loading = true;
  paintLoadOlderAffordance(affordance, "loading");
  const anchor = captureScrollAnchor(section);
  try {
    const response = await fetch(olderHistoryUrl(itemId, cursor), { cache: "no-store" });
    const body = (await response.json().catch(() => null)) as ItemDetailResponse | null;
    if (current !== itemId || historyPaging !== paging) return;
    // A post-upload refresh may have rebuilt the section while this page was
    // in flight: merge into the section that is actually showing now, never
    // the detached one captured at click time.
    const liveSection = bodyEl().querySelector<HTMLElement>(".history-section");
    const liveAffordance = liveSection ? findLoadOlderAffordance(liveSection) : null;
    // If a refresh rebuilt the section in flight, it already restored the
    // reading position at rebuild time: land on that position, not the one
    // captured at click time.
    const landingAnchor =
      liveSection && liveSection !== section
        ? (captureScrollAnchor(liveSection) ?? anchor)
        : anchor;
    if (response.status === 400) {
      paging.loading = false;
      paging.failed = false;
      paging.hasMore = false;
      paging.nextCursor = null;
      liveAffordance?.root.remove();
      restoreScrollAnchor(liveSection ?? bodyEl(), landingAnchor);
      return;
    }
    if (!body?.ok) throw new Error("older page failed");
    const { merged, added } = mergeOlderEntries(loadedHistory, body.item.history);
    loadedHistory = merged;
    if (added.length)
      liveSection
        ?.querySelector<HTMLElement>(".history")
        ?.append(...historyEventRows(itemId, added));
    const info = pagingInfoOf(body.hasMore, body.nextCursor);
    paging.loading = false;
    paging.failed = false;
    paging.hasMore = info?.hasMore === true;
    paging.nextCursor = info?.hasMore ? info.nextCursor : null;
    measureComments();
    if (!paging.hasMore || !paging.nextCursor || (!added.length && paging.nextCursor === cursor)) {
      paging.hasMore = false;
      paging.nextCursor = null;
      liveAffordance?.root.remove();
    } else if (liveAffordance) {
      paintLoadOlderAffordance(liveAffordance, "ready");
      if (hadFocus) liveAffordance.button.focus({ preventScroll: true });
    }
    // Restore only after the affordance settles: removing it above the rows
    // shifts every row up, so restoring first would leave the anchor one
    // control-height away from where the reader was.
    restoreScrollAnchor(liveSection ?? bodyEl(), landingAnchor);
  } catch {
    if (current !== itemId || historyPaging !== paging) return;
    paging.loading = false;
    paging.failed = true;
    const liveSection = bodyEl().querySelector<HTMLElement>(".history-section");
    const liveAffordance = liveSection ? findLoadOlderAffordance(liveSection) : null;
    const landingAnchor =
      liveSection && liveSection !== section
        ? (captureScrollAnchor(liveSection) ?? anchor)
        : anchor;
    if (liveAffordance) paintLoadOlderAffordance(liveAffordance, "failed");
    restoreScrollAnchor(liveSection ?? bodyEl(), landingAnchor);
    if (hadFocus) liveAffordance?.button.focus({ preventScroll: true });
  }
}

/**
 * The History section: every loaded event newest first. A paged reply with older
 * events still to come carries the "Load older" affordance at its top; a
 * full-history reply carries none and renders exactly as before paging.
 */
function historySection(item: ItemDetail, paging?: HistoryPagingInfo | null): HTMLElement | null {
  const rows = historyEventRows(item.id, item.history);
  if (!rows.length) return null;
  const parts: Node[] = [];
  if (paging?.hasMore) parts.push(loadOlderAffordance(item.id));
  parts.push(el("ol", { className: "history" }, rows));
  const built = section("History", parts);
  built.classList.add("history-section");
  return built;
}

/**
 * Re-reads the open item and swaps only its History section, so new attachments appear
 * without a reload and without touching the answer box or its draft. Older pages already
 * loaded stay loaded behind the refreshed newest page, with their cursor and the reading
 * position kept. The board behind refreshes through the same callback an answer uses.
 */
async function refreshHistory(id: string, onAnswered?: () => void) {
  const sectionBefore = bodyEl().querySelector<HTMLElement>(".history-section");
  const anchor = sectionBefore ? captureScrollAnchor(sectionBefore) : null;
  try {
    const response = await fetch(initialHistoryUrl(id), { cache: "no-store" });
    const body = (await response.json().catch(() => null)) as ItemDetailResponse | null;
    if (current !== id || !body?.ok) return;
    // Page loads that landed while this refresh was in flight own the cursor:
    // preserve the same-item paging state as it stands now, never a snapshot
    // from before the fetch (which would reopen a finished cursor). The state
    // object itself stays in place, so a page still in flight keeps its
    // identity and merges into the rebuilt section when it lands.
    const info =
      historyPaging && historyPaging.itemId === id
        ? { hasMore: historyPaging.hasMore, nextCursor: historyPaging.nextCursor }
        : pagingInfoOf(body.hasMore, body.nextCursor);
    const merged = mergeRefreshedEntries(loadedHistory, body.item.history);
    loadedHistory = merged;
    if (!historyPaging || historyPaging.itemId !== id) setHistoryPaging(body.item.id, info);
    const rebuilt = historySection({ ...body.item, history: merged }, info);
    const existing = bodyEl().querySelector(".history-section");
    if (existing && rebuilt) existing.replaceWith(rebuilt);
    else if (rebuilt) bodyEl().append(rebuilt);
    else existing?.remove();
    // The rebuilt history carries fresh comment rows: clamp long ones like a full load.
    measureComments();
    wireCommentResize();
    restoreScrollAnchor(bodyEl(), anchor);
    titleEl().textContent = body.item.title;
    // Still viewing this item: the refreshed history is seen, so it clears the card's dot.
    recordViewedDetail(body.item);
  } catch {
    return;
  }
  onAnswered?.();
}

async function load(
  id: string,
  onAnswered?: () => void,
  onUncertain?: () => void,
  onOpenItem?: (prerequisite: ResolvedDependency) => void,
  boardItems?: readonly Item[],
  onViewed?: () => void,
) {
  // This card's bot messages load beside the details, read-only, but never block the
  // paint: the details render first in the single column, and the messages column is
  // inserted around them when the read lands. A failed read leaves the single column.
  const messagesPromise = (async (): Promise<BotMessage[]> => {
    try {
      const response = await fetch("/api/messages", { cache: "no-store" });
      const body = (await response.json().catch(() => null)) as MessagesResponse | null;
      return body?.ok ? body.messages : [];
    } catch {
      return [];
    }
  })();
  let message: string;
  try {
    const response = await fetch(initialHistoryUrl(id), { cache: "no-store" });
    const body = (await response.json().catch(() => null)) as ItemDetailResponse | null;
    if (current !== id) return;
    if (body?.ok) {
      const subject: MessageCardRef = {
        id: body.item.id,
        owner: body.item.owner,
        number: body.item.number,
      };
      // The details open on the newest page. A reply with paging fields and older
      // events still to come carries the "Load older" affordance; a full-history
      // reply (no paging fields) carries none and renders exactly as before.
      const pagingInfo = pagingInfoOf(body.hasMore, body.nextCursor);
      setHistoryPaging(body.item.id, pagingInfo);
      loadedHistory = [...body.item.history];
      const changeBots = [
        ...new Set([...(boardItems ?? []).map((candidate) => candidate.owner), body.item.owner]),
      ];
      bodyEl().replaceChildren(
        ...renderDetail(
          body.item,
          onAnswered,
          onUncertain,
          onOpenItem,
          false,
          [],
          pagingInfo,
          changeBots,
        ),
      );
      measureComments();
      wireCommentResize();
      titleEl().textContent = body.item.title;
      bodyEl().removeAttribute("aria-busy");
      // The details now showing count as seen: store their newest events so the
      // card behind loses its dot on the next board render.
      recordViewedDetail(body.item);
      onViewed?.();
      void messagesPromise.then((all) => {
        if (current !== id) return;
        insertMessagesColumn(
          messagesForCard(all, subject, boardItems?.length ? boardItems : [subject]),
        );
      });
      // Background worker enrichment lands after this paint; refresh the Workers
      // section in place when it does, without touching drafts, scroll, or focus.
      if (workersPending(body.item)) void refreshWorkersWhenLanded(id);
      return;
    }
    message = body?.error ?? `The board server answered ${response.status}.`;
  } catch {
    if (current !== id) return;
    message = "The board server is not reachable.";
  }
  setDetailWide(false);
  clearAttachControls();
  historyPaging = null;
  loadedHistory = [];
  bodyEl().removeAttribute("aria-busy");
  bodyEl().querySelector(".detail-loading")?.remove();
  bodyEl().append(
    el("div", { className: "detail-error", role: "alert" }, [
      el("strong", {}, ["Can't load details."]),
      el("span", {}, [message]),
    ]),
  );
}

/**
 * Opens the details modal for a card: the list data shows at once, then the full details load.
 * `onAnswered` runs after an answer sent from the modal, so the board behind can refresh.
 */
export function openDetail(
  item: Item,
  columnTitle: string,
  onAnswered?: () => void,
  onOpenItem?: (prerequisite: ResolvedDependency) => void,
  boardItems?: readonly Item[],
  onViewed?: () => void,
) {
  setDetailLocked(false);
  setDetailWide(false);
  wireDetailChrome();
  wireAttachInput();
  current = item.id;
  // Detach the previous card's attach controls synchronously, before the new detail
  // loads: paste or drop landing during the switch must not reach the old item.
  clearAttachControls();
  historyPaging = null;
  loadedHistory = [];
  titleEl().textContent = item.title;
  bodyEl().setAttribute("aria-busy", "true");
  bodyEl().replaceChildren(
    summary(columnTitle, item.status, item.owner, item.number, item.assignee, item.changedAt),
    el("p", { className: "detail-loading" }, ["Loading"]),
  );
  if (!dialogEl().open) dialogEl().api.open();
  // An uncertain outcome refreshes the board behind the modal, like a confirmed one.
  load(item.id, onAnswered, onAnswered, onOpenItem, boardItems, onViewed);
}

/**
 * Opens the same details modal read-only, from a payload the caller already
 * loaded: no fetch, no answer controls, and no attach controls. Closing it
 * returns focus the same way as any other detail open, so a caller behind
 * the modal (the decisions list) can take focus back to its row.
 */
export function openDetailReadOnly(detail: ItemDetail) {
  setDetailLocked(false);
  wireDetailChrome();
  current = detail.id;
  clearAttachControls();
  // Read-only details carry no paging fields and no "Load older" affordance.
  historyPaging = null;
  loadedHistory = [...detail.history];
  titleEl().textContent = detail.title;
  bodyEl().replaceChildren(...renderDetail(detail, undefined, undefined, undefined, true));
  measureComments();
  wireCommentResize();
  bodyEl().removeAttribute("aria-busy");
  if (!dialogEl().open) dialogEl().api.open();
}

let detailChromeWired = false;

/**
 * Wires the close icon and the close listener once, on the first open, so
 * importing this module touches no element, like wireAttachInput. If the
 * card was redrawn while the modal was open, the dialog can't return focus
 * to the old button, so closing sends it to the card's current button.
 */
function wireDetailChrome() {
  if (detailChromeWired) return;
  detailChromeWired = true;
  closeEl().innerHTML = CLOSE_ICON;
  dialogEl().addEventListener("openchangecomplete", (event) => {
    if ((event as CustomEvent<{ value: boolean }>).detail.value) return;
    hideDropOverlay();
    clearAttachControls();
    if (!current) return;
    const id = current;
    current = null;
    historyPaging = null;
    loadedHistory = [];
    if (document.activeElement && document.activeElement !== document.body) return;
    document
      .querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"] button.card-open`)
      ?.focus();
  });
}
