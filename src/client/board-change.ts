import { type PendingBoardChangeSummary, type Status, statusDisplayLabel } from "../board";
import {
  type BoardChangeResponse,
  MAX_CANCEL_REASON_LENGTH,
  MAX_WAIT_NOTE_LENGTH,
} from "../board-change";
import { el } from "./dom";

/** Every status a card field may ask for, in board order, Canceled last. */
export const BOARD_CHANGE_STATUSES: readonly Status[] = [
  "needs_you",
  "in_progress",
  "waiting",
  "planned",
  "done",
  "canceled",
];

/** One change a user can ask for: a new status, or a new owning bot. Never both. */
export type BoardChangeTarget = { kind: "status"; status: Status } | { kind: "bot"; bot: string };

/** The card facts a change control starts from. Server truth, never a guess at the target. */
export interface BoardChangeSubject {
  id: string;
  status: Status;
  owner: string;
  version?: number | null;
}

/** The reply of one send, plus the one local outcome the server type cannot name. */
export type SendBoardChangeResult =
  BoardChangeResponse | { ok: false; error: string; code: "unreachable" };

/** Pending records carried by the latest board payload, by item id. */
let payloadPending = new Map<string, PendingBoardChangeSummary>();
/** Pending records from this session's own accepted sends, until a board load settles them. */
const localPending = new Map<string, PendingBoardChangeSummary>();
/** Conflict and not-sent lines to keep showing for an item, keyed by item id. */
const feedbackById = new Map<string, string>();
/** Items with a send in flight right now. A second send for the same item never starts. */
const inFlightIds = new Set<string>();

/** Clears every board-change client state. Tests call this between cases. */
export function clearBoardChangeState() {
  payloadPending = new Map();
  localPending.clear();
  feedbackById.clear();
  inFlightIds.clear();
}

/**
 * Takes the pending records from one board payload. A local record this load
 * no longer carries has been settled server-side (landed, superseded, or
 * expired), so it ends here too: the card then shows the resulting state.
 */
export function setPendingBoardChanges(list: readonly PendingBoardChangeSummary[] | undefined) {
  payloadPending = new Map((list ?? []).map((pending) => [pending.itemId, pending]));
  for (const itemId of [...localPending.keys()]) {
    if (!payloadPending.has(itemId)) localPending.delete(itemId);
  }
}

/** The pending change for one item, from the payload when carried, else from this session. */
export function pendingBoardChangeFor(itemId: string): PendingBoardChangeSummary | null {
  return payloadPending.get(itemId) ?? localPending.get(itemId) ?? null;
}

/** The stored conflict line for one item, or null when there is none. */
export function boardChangeFeedback(itemId: string): string | null {
  return feedbackById.get(itemId) ?? null;
}

/** Stores or clears the conflict line for one item. */
export function setBoardChangeFeedback(itemId: string, message: string | null) {
  if (message === null) feedbackById.delete(itemId);
  else feedbackById.set(itemId, message);
}

/** True while a change request for this item is still sending. */
export function isBoardChangeInFlight(itemId: string): boolean {
  return inFlightIds.has(itemId);
}

/** The one-line pending label: the target status, or the target owner for a bot change. */
export function pendingLabel(pending: PendingBoardChangeSummary): string {
  return pending.targetStatus !== null
    ? `Pending: ${statusDisplayLabel(pending.targetStatus)}`
    : `Pending: owner ${pending.targetBot ?? ""}`;
}

/** True when the target already matches the card's current status or owner. */
export function isSameBoardChangeTarget(subject: BoardChangeSubject, target: BoardChangeTarget) {
  return target.kind === "status" ? subject.status === target.status : subject.owner === target.bot;
}

/**
 * The change a drop on a board column asks for, or null when the drop asks for
 * nothing: the card is already in that column's status, the column is not a
 * status column, or a change for the card is already pending or sending.
 * Dropping on the same column is a local no-op; no request is sent for it.
 */
export function boardChangeDropTarget(
  subject: BoardChangeSubject,
  columnKey: string,
): BoardChangeTarget | null {
  if (!(BOARD_CHANGE_STATUSES as readonly string[]).includes(columnKey)) return null;
  const status = columnKey as Status;
  if (subject.status === status) return null;
  return { kind: "status", status };
}

/** True when the target needs a typed prompt before anything is sent. */
export function needsBoardChangePrompt(target: BoardChangeTarget): boolean {
  return target.kind === "status" && (target.status === "waiting" || target.status === "canceled");
}

/**
 * Checks one prompt text for its target: Waiting needs a note of at most 200
 * characters, Canceled needs a reason of at most 1,000, each non-empty after
 * trimming. The text is sent trimmed at both ends, as typed inside.
 */
export function validateBoardChangePrompt(
  target: BoardChangeTarget,
  text: string,
): { ok: true; text: string } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (target.kind === "status" && target.status === "waiting") {
    if (trimmed === "") return { ok: false, error: "Write a wait note first." };
    if (trimmed.length > MAX_WAIT_NOTE_LENGTH) {
      return { ok: false, error: "That wait note is too long. Keep it to 200 characters." };
    }
    return { ok: true, text: trimmed };
  }
  if (target.kind === "status" && target.status === "canceled") {
    if (trimmed === "") return { ok: false, error: "Write a cancel reason first." };
    if (trimmed.length > MAX_CANCEL_REASON_LENGTH) {
      return { ok: false, error: "That cancel reason is too long. Keep it to 1,000 characters." };
    }
    return { ok: true, text: trimmed };
  }
  return { ok: true, text: trimmed };
}

/** The request body for one send. The prompt text rides only with its own target. */
export function boardChangeBody(
  expectedVersion: number,
  target: BoardChangeTarget,
  promptText: string | null,
): Record<string, unknown> {
  const body: Record<string, unknown> = { expectedVersion };
  if (target.kind === "bot") {
    body.bot = target.bot;
    return body;
  }
  body.status = target.status;
  if (target.status === "waiting" && promptText !== null) body.note = promptText;
  if (target.status === "canceled" && promptText !== null) body.reason = promptText;
  return body;
}

/**
 * The line shown for a refused change. The server's own sentence leads; the
 * current status and owner it sent ride along, so a version conflict shows
 * the state the card is really in now. A pending conflict also names the
 * pending target that is in the way.
 */
export function boardChangeConflictMessage(result: {
  ok: boolean;
  error: string;
  code?: string;
  pending?: PendingBoardChangeSummary;
  currentStatus?: Status;
  currentOwner?: string;
}): string {
  let message = result.error;
  if (result.code === "pending_conflict" && result.pending) {
    message += ` (${pendingLabel(result.pending)}.)`;
  }
  if (result.currentStatus !== undefined || result.currentOwner !== undefined) {
    const parts: string[] = [];
    if (result.currentStatus !== undefined) parts.push(statusDisplayLabel(result.currentStatus));
    if (result.currentOwner !== undefined) parts.push(`owner ${result.currentOwner}`);
    if (parts.length) message += ` Current now: ${parts.join(", ")}.`;
  }
  return message;
}

/** Posts one board-change request. A dead server reads as unreachable; its text is never a refusal. */
export async function sendBoardChange(
  fetchFn: typeof fetch,
  itemId: string,
  body: Record<string, unknown>,
): Promise<SendBoardChangeResult> {
  try {
    const response = await fetchFn(`/api/items/${encodeURIComponent(itemId)}/board-change`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    const parsed = (await response.json().catch(() => null)) as BoardChangeResponse | null;
    if (parsed?.ok === true) return parsed;
    if (parsed && !parsed.ok && typeof parsed.error === "string" && parsed.error) return parsed;
    return {
      ok: false,
      error: `The board server answered ${response.status}. The change was not sent.`,
    };
  } catch {
    return {
      ok: false,
      error: "The board server is not reachable. The change was not sent.",
      code: "unreachable",
    };
  }
}

/**
 * The one pending line one item shows wherever it is rendered: the pending
 * label, plus the saved-but-not-woken sentence while the wake has not gone
 * through, matching how a saved card with a failed wake reads. Null when
 * nothing is pending for the item.
 */
export function renderPendingBoardChangeLine(itemId: string): HTMLElement | null {
  const pending = pendingBoardChangeFor(itemId);
  if (pending === null) return null;
  const line = el("p", { className: "board-change-pending", role: "status" }, [
    pendingLabel(pending),
  ]);
  if (!pending.woken) line.append(" Change saved. The owning bot was not woken.");
  if (pending.fallbackToChief) line.title = `Asked ${pending.routedTo} to pass this on`;
  return line;
}

export interface BoardChangeControlsOptions {
  /** The card facts at render time. The fields start on these values. */
  subject: BoardChangeSubject;
  /** The owning-bot choices for the owner field; the current owner always joins. */
  bots: readonly string[];
  /** The version source at send time. Null blocks the send with the unknown-version line. */
  resolveVersion: () => Promise<number | null>;
  /** Runs after an accepted send, so the board behind can refresh and carry the pending record. */
  onPending?: (pending: PendingBoardChangeSummary) => void;
  /** Runs after a refusal, so the board behind can refresh to the current state. */
  onRefused?: () => void;
  /** Reports a send in flight, so a details modal can lock dismissal while it lasts. */
  onSendingChange?: (sending: boolean) => void;
  /** The fetch to send with. Defaults to the page fetch; tests pass a stub. */
  fetchFn?: typeof fetch;
}

export interface BoardChangeControls {
  root: HTMLElement;
  /** Starts one change the way a field change or a column drop does. Returns true when it started. */
  requestTarget: (target: BoardChangeTarget) => boolean;
  /** True while this control's send is in flight. */
  isSending: () => boolean;
}

/**
 * The status and owning-bot fields for one card, on the board or in its
 * details, with the prompts and refusals shown in the same place. Changing a
 * field never changes the card itself: the fields stay on the server values
 * until a board load shows the target state. Waiting and Canceled open an
 * inline prompt first; canceling it sends nothing. While a change is pending
 * or sending the fields are disabled, and an attempt from a stale control
 * shows the pending line instead of sending a second request.
 */
export function renderBoardChangeControls(
  options: BoardChangeControlsOptions,
): BoardChangeControls {
  const fetchFn = options.fetchFn ?? fetch;
  const subject: BoardChangeSubject = { ...options.subject };
  const itemId = subject.id;

  const pendingLine = el("p", { className: "board-change-pending", role: "status" });
  const statusSelect = el("select", {
    className: "board-change-status",
    ariaLabel: "Change status",
  });
  for (const status of BOARD_CHANGE_STATUSES) {
    const option = el("option", { value: status }, [statusDisplayLabel(status)]);
    statusSelect.append(option);
  }
  const ownerSelect = el("select", {
    className: "board-change-owner",
    ariaLabel: "Change owning bot",
  });
  const botNames = [...new Set([...options.bots, subject.owner].filter((bot) => bot !== ""))];
  for (const bot of botNames) {
    ownerSelect.append(el("option", { value: bot }, [bot]));
  }

  const promptLabel = el("label", { className: "board-change-prompt-label" }, ["Wait note"]);
  const promptText = el("textarea", {
    className: "board-change-prompt-text",
    rows: 2,
    autocomplete: "off",
  });
  const promptError = el("p", { className: "board-change-error", role: "alert" });
  promptError.hidden = true;
  const promptSend = el(
    "button",
    { type: "submit", className: "button-primary board-change-send" },
    ["Send request"],
  );
  const promptCancel = el(
    "button",
    { type: "button", className: "button-secondary board-change-cancel" },
    ["Cancel"],
  );
  const promptForm = el("form", { className: "board-change-prompt", hidden: true }, [
    promptLabel,
    promptText,
    promptError,
    el("div", { className: "board-change-prompt-actions" }, [promptSend, promptCancel]),
  ]);

  const feedback = el("p", { className: "board-change-feedback", role: "alert" });
  feedback.hidden = true;
  const sendingLine = el("p", { className: "board-change-sending", role: "status" }, [
    "Sending change request…",
  ]);
  sendingLine.hidden = true;

  const root = el("div", { className: "board-change-controls" }, [
    pendingLine,
    el("div", { className: "board-change-fields" }, [
      el("label", { className: "board-change-field" }, [
        el("span", { className: "board-change-field-label" }, ["Status"]),
        statusSelect,
      ]),
      el("label", { className: "board-change-field" }, [
        el("span", { className: "board-change-field-label" }, ["Owner"]),
        ownerSelect,
      ]),
    ]),
    promptForm,
    feedback,
    sendingLine,
  ]);
  // Using the fields never opens the card's details behind them.
  root.addEventListener("click", (event) => event.stopPropagation());

  let promptTarget: BoardChangeTarget | null = null;
  let sending = false;

  function ensureOwnerOption(bot: string) {
    const exists = Array.from(ownerSelect.querySelectorAll("option")).some(
      (option) => option.value === bot,
    );
    if (!exists && bot !== "") ownerSelect.append(el("option", { value: bot }, [bot]));
  }

  /** Puts both fields back on the server values held here. */
  function resetFields() {
    statusSelect.value = subject.status;
    ensureOwnerOption(subject.owner);
    ownerSelect.value = subject.owner;
  }

  /** Repaints the pending line, the stored feedback, and the disabled states from current state. */
  function paint() {
    const pending = pendingBoardChangeFor(itemId);
    pendingLine.hidden = pending === null;
    if (pending !== null) {
      pendingLine.textContent = pendingLabel(pending);
      if (!pending.woken) pendingLine.append(" Change saved. The owning bot was not woken.");
      pendingLine.title = pending.fallbackToChief
        ? `Asked ${pending.routedTo} to pass this on`
        : "";
    }
    const stored = boardChangeFeedback(itemId);
    feedback.hidden = stored === null;
    feedback.textContent = stored ?? "";
    sendingLine.hidden = !sending;
    const locked = pending !== null || sending || promptTarget !== null;
    statusSelect.disabled = locked;
    ownerSelect.disabled = locked;
  }

  function showPrompt(target: BoardChangeTarget) {
    promptTarget = target;
    const waiting = target.kind === "status" && target.status === "waiting";
    promptLabel.textContent = waiting ? "Wait note (required)" : "Cancel reason (required)";
    promptText.setAttribute("aria-label", waiting ? "Wait note" : "Cancel reason");
    promptText.maxLength = waiting ? MAX_WAIT_NOTE_LENGTH : MAX_CANCEL_REASON_LENGTH;
    promptText.value = "";
    promptError.hidden = true;
    promptError.textContent = "";
    promptForm.hidden = false;
    paint();
    promptText.focus();
  }

  function hidePrompt() {
    promptTarget = null;
    promptForm.hidden = true;
    promptText.value = "";
    promptError.hidden = true;
    promptError.textContent = "";
  }

  function start(target: BoardChangeTarget): boolean {
    const pending = pendingBoardChangeFor(itemId);
    if (pending !== null) {
      setBoardChangeFeedback(
        itemId,
        "That card already has a change waiting. Wait for it to land or expire.",
      );
      resetFields();
      paint();
      return false;
    }
    if (inFlightIds.has(itemId)) {
      setBoardChangeFeedback(itemId, "Wait for the change to finish sending.");
      resetFields();
      paint();
      return false;
    }
    if (isSameBoardChangeTarget(subject, target)) {
      resetFields();
      paint();
      return false;
    }
    if (target.kind === "status") statusSelect.value = target.status;
    else {
      ensureOwnerOption(target.bot);
      ownerSelect.value = target.bot;
    }
    if (needsBoardChangePrompt(target)) {
      showPrompt(target);
      return true;
    }
    void send(target, null);
    return true;
  }

  async function send(target: BoardChangeTarget, text: string | null) {
    sending = true;
    inFlightIds.add(itemId);
    options.onSendingChange?.(true);
    paint();
    try {
      const version = await options.resolveVersion();
      if (version === null || !Number.isSafeInteger(version) || version <= 0) {
        setBoardChangeFeedback(
          itemId,
          "Could not read the card version. Refresh the board and try again.",
        );
        resetFields();
        paint();
        options.onRefused?.();
        return;
      }
      const result = await sendBoardChange(fetchFn, itemId, boardChangeBody(version, target, text));
      hidePrompt();
      if (result.ok) {
        localPending.set(itemId, result.pending);
        setBoardChangeFeedback(itemId, null);
        resetFields();
        paint();
        options.onPending?.(result.pending);
        return;
      }
      if ("pending" in result && result.pending) localPending.set(itemId, result.pending);
      const evidence = "currentStatus" in result ? result : null;
      if (evidence?.currentStatus !== undefined) subject.status = evidence.currentStatus;
      if (evidence?.currentOwner !== undefined) {
        subject.owner = evidence.currentOwner;
        ensureOwnerOption(subject.owner);
      }
      setBoardChangeFeedback(itemId, boardChangeConflictMessage(result));
      resetFields();
      paint();
      options.onRefused?.();
    } finally {
      sending = false;
      inFlightIds.delete(itemId);
      options.onSendingChange?.(false);
      paint();
    }
  }

  statusSelect.addEventListener("change", () => {
    const status = statusSelect.value as Status;
    if ((BOARD_CHANGE_STATUSES as readonly string[]).includes(status)) {
      start({ kind: "status", status });
    } else {
      resetFields();
    }
  });
  ownerSelect.addEventListener("change", () => {
    const bot = ownerSelect.value.trim();
    if (bot !== "") start({ kind: "bot", bot });
    else resetFields();
  });

  promptForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const target = promptTarget;
    if (target === null) return;
    const checked = validateBoardChangePrompt(target, promptText.value);
    if (!checked.ok) {
      promptError.hidden = false;
      promptError.textContent = checked.error;
      promptText.focus();
      return;
    }
    void send(target, checked.text);
  });
  promptCancel.addEventListener("click", (event) => {
    event.stopPropagation();
    hidePrompt();
    resetFields();
    paint();
  });

  resetFields();
  paint();
  return {
    root,
    requestTarget: start,
    isSending: () => sending,
  };
}
