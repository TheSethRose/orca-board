import "@ui-sdk/web/avatar";
import "@ui-sdk/web/collapsible";
import "@ui-sdk/web/dialog";
import "@ui-sdk/web/toggle";
import {
  type BotMessage,
  buildBoard,
  COLUMNS,
  type ColumnKey,
  type ColumnSettings,
  captureDoneClear,
  cardNumberLabel,
  chainOpenTarget,
  type DependencyState,
  type DoneClearState,
  type Item,
  type ItemsResponse,
  initialColumnSettings,
  insertionSlot,
  isRecentMessage,
  itemLabel,
  type MessagesResponse,
  mergeVisibleOrder,
  moveColumnKey,
  NO_ACTIVE_WAIT_LABEL,
  NO_DEADLINE_LABEL,
  nextWakeAt,
  type OrphanReport,
  parseColumnOrder,
  parseDoneClear,
  partitionPlanned,
  plannedBlocked,
  primaryWorker,
  type ResolvedDependency,
  recentMessageCounts,
  setBotHidden,
  setColumnHidden,
  setPlannedBlockedOpen,
  snoozedListLabel,
  statusDisplayLabel,
  untilLabel,
  type WorkerSummary,
  waitingOnLabels,
  waitState,
  workerCardIdentity,
} from "../board";
import {
  type BoardViewSnapshot,
  type BoardViewState,
  readOnlyDetail,
  restoreBoardPosition,
  restoredBoardState,
} from "../decisions";
import type { ItemDetailResponse } from "../detail";
import { ALL_BOTS, chipsToBots, initialBots, withBotParam } from "../filter";
import { type Control, type FocusSpot, focusTarget } from "../focus";
import { parseStaleDays, STALE_DAYS_KEY } from "../stale";
import { nextPollDelay, timeLabel, validTime } from "../timing";
import { lastViewed } from "../unseen";
import { answerFeedback, renderAnswerControls } from "./answer";
import {
  type BoardChangeControls,
  boardChangeDropTarget,
  boardChangeFeedback,
  isBoardChangeInFlight,
  pendingBoardChangeFor,
  renderBoardChangeControls,
  setPendingBoardChanges,
} from "./board-change";
import { initDecisions } from "./decisions";
import { openDetail, openDetailReadOnly } from "./detail";
import { el, icon, renderAvatar, renderCopyButton, setTime } from "./dom";
import {
  ARROW_ICON,
  CHEVRON_DOWN_ICON,
  EYE_OFF_ICON,
  GRIP_ICON,
  LOCK_ICON,
  PR_ICON,
  REFRESH_ICON,
  SEARCH_ICON,
  SLIDERS_ICON,
  STATUS_ICONS,
} from "./icons";
import { createMessagesPanel } from "./messages-panel";
import { initNewCard } from "./new-card";
import { initOrphans } from "./orphans";
import { initSearch } from "./search";
import { initStale } from "./stale";
import { createViewMenu, type ViewMenu } from "./view-menu";
import { createEllipsisMeasurer, nameBelowFloor } from "./worker-fit";

const POLL_MS = 12_000;
const BOTS_KEY = "orca-board:bots";
const DONE_COLLAPSED_KEY = "orca-board:done-collapsed";
const DONE_CLEARED_KEY = "orca-board:done-cleared";
const COLUMN_SETTINGS_KEY = "orca-board:column-settings";
/** The older order-only key, read once to migrate into the shared settings when the shared key is absent. */
const COLUMN_ORDER_KEY = "orca-board:column-order";

const boardEl = document.getElementById("board") as HTMLElement;
const alertEl = document.getElementById("alert") as HTMLElement;
const noticeEl = document.getElementById("notice") as HTMLElement;
const savedNoticeEl = document.getElementById("saved-notice") as HTMLElement;
const updatedEl = document.getElementById("updated") as HTMLElement;
const refreshButtonEl = document.getElementById("board-refresh") as HTMLButtonElement;
refreshButtonEl.append(icon(REFRESH_ICON, "refresh-icon", "md"));
const searchIconEl = document.querySelector(".search-icon");
if (searchIconEl) searchIconEl.innerHTML = SEARCH_ICON;
const viewButtonEl = document.getElementById("view-open") as HTMLButtonElement | null;
const viewMenuEl = document.getElementById("view-menu") as HTMLElement | null;
if (viewButtonEl) viewButtonEl.prepend(icon(SLIDERS_ICON, "view-icon", "sm"));
const filterEl = document.getElementById("bot-filter") as HTMLElement & { value: string[] };
const columnsButtonEl = document.getElementById("columns-open") as HTMLButtonElement;
const columnsPanelEl = document.getElementById("columns-panel") as HTMLElement;
const columnsListEl = document.getElementById("columns-list") as HTMLElement;
const hideBotsButtonEl = document.getElementById("hide-bots-open") as HTMLButtonElement;
const hideBotsPanelEl = document.getElementById("hide-bots-panel") as HTMLElement;
const hideBotsListEl = document.getElementById("hide-bots-list") as HTMLElement;
const snoozedButtonEl = document.getElementById("snoozed-open") as HTMLButtonElement;
const snoozedPanelEl = document.getElementById("snoozed-panel") as HTMLElement;
const snoozedListEl = document.getElementById("snoozed-list") as HTMLElement;
const messagesButtonEl = document.getElementById("messages-open") as HTMLButtonElement;
const messagesPanelEl = document.getElementById("messages-panel") as HTMLElement;
const messagesBackdropEl = document.getElementById("messages-backdrop") as HTMLElement;
const messagesCloseEl = document.getElementById("messages-close") as HTMLButtonElement;
const messagesFilterEl = document.getElementById("messages-filter") as HTMLElement;
const messagesFilterLabelEl = document.getElementById("messages-filter-label") as HTMLElement;
const messagesClearEl = document.getElementById("messages-clear") as HTMLButtonElement;
const messagesStateEl = document.getElementById("messages-state") as HTMLElement;
const messagesListEl = document.getElementById("messages-list") as HTMLElement;

let items: Item[] = [];
let loadedAt: number | null = null;
/**
 * The instant the current items payload was loaded, used only to judge snooze
 * visibility. Every render from that payload shares it, so a local redraw cannot
 * resurrect a card whose snooze expired after the load; the next successful refresh
 * replaces payload and instant together. List labels keep using the live clock.
 */
let snoozedAt: number | null = null;
let failedAt: number | null = null;
let bots = initialBots(location.search, readLocal(BOTS_KEY));
/** The bots the chips show as chosen: `bots` minus names no item has. Empty means All. */
let shownBots = bots;
/** Every bot that owned a visible item at the last render, for the Hide bots picker. */
let knownBots: string[] = [];
/** The cards snoozed into the future at the last render, soonest return first. */
let snoozedItems: Item[] = [];

/** The last good bot messages, refreshed on the board's own cycle. */
let boardMessages: BotMessage[] = [];
/** Whether the last messages read failed; the panel then shows its one-line error. */
let messagesFailed = false;

/** The stored Clear state, or null when Done was never cleared (or storage is invalid). */
let doneClear: DoneClearState | null = parseDoneClear(readLocal(DONE_CLEARED_KEY), Date.now());

/** The stale cut-off in days, from this browser's stored value; 0 turns the stale view off. */
let staleDays: number = parseStaleDays(readLocal(STALE_DAYS_KEY));

/**
 * The user's column settings: order plus hidden columns, in one stored value. An older
 * order-only value is folded in and saved in the shared shape when this is first read and
 * the shared key is absent. A load never rewrites settings for any other reason.
 */
const storedColumnSettings = readLocal(COLUMN_SETTINGS_KEY);
let columnSettings: ColumnSettings = initialColumnSettings(
  storedColumnSettings,
  readLocal(COLUMN_ORDER_KEY),
);
if (storedColumnSettings === null && parseColumnOrder(readLocal(COLUMN_ORDER_KEY)) !== null) {
  writeLocal(COLUMN_SETTINGS_KEY, JSON.stringify(columnSettings));
}

/** A column drag in progress, from grip pointerdown until drop or cancel. */
interface ColumnDrag {
  key: string;
  handle: HTMLElement;
  section: HTMLElement;
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  dragging: boolean;
  /** Insertion place in the column list with the dragged column taken out, or null before the drag moves. */
  insertIndex: number | null;
}

let columnDrag: ColumnDrag | null = null;

/** The change controls rendered on each card, by item id, so a column drop reaches the card it started from. */
const cardChangeControls = new Map<string, BoardChangeControls>();

/** The item id of the card drag in progress, or null when no card is being dragged. */
let cardDragId: string | null = null;

/** The global decisions view, wired at startup; renderColumns refreshes its count. */
let decisionsView: ReturnType<typeof initDecisions> | null = null;

/** The header search, wired at startup; renderColumns refreshes its open results. */
let searchView: ReturnType<typeof initSearch> | null = null;

/** The stale view, wired at startup; renderColumns refreshes its count and open list. */
let staleView: ReturnType<typeof initStale> | null = null;

/**
 * The latest orphan report from the board payload. Undefined until the first
 * comparison lands (paint-first), which the workers view reads as checking,
 * never as zero orphans. Kept across failed refreshes like the items.
 */
let orphanReport: OrphanReport | undefined;

/** The workers-without-a-card view, wired at startup; renderColumns refreshes its count. */
let orphansView: ReturnType<typeof initOrphans> | null = null;

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be full or blocked; the URL still holds the filter.
  }
}

/** Everything a card shows except its relative time, which the ticker updates in place. */
const signature = (item: Item, dependencies?: DependencyState, messageCount = 0) =>
  JSON.stringify([
    item.title,
    item.status,
    item.owner,
    item.number,
    item.assignee,
    item.pr,
    item.questions,
    // The message badge count is part of what the card shows, like the answer feedback.
    messageCount,
    item.wait,
    // Dependency state decides the group, the blocked appearance and the waiting-on
    // line, so any change to it must count as a card change and force a re-render:
    // a promotion or demotion moves the card between groups with a fresh look.
    item.status === "planned"
      ? [
          dependencies?.blockedLabel ?? null,
          dependencies?.loop ?? false,
          dependencies?.invalid ?? false,
          dependencies?.readyNext ?? false,
          plannedBlocked(dependencies),
          waitingOnLabels(dependencies),
        ]
      : null,
    // Answer feedback survives redraws, so it is part of what the card shows.
    answerFeedback(item.id),
    // Worker line: a changed worker (new note, new state) must re-render the card.
    item.workers ?? null,
    // The new-since-you-looked dot changes sight unseen, so it counts as a card change.
    lastViewed.hasUnseen(item),
    // A pending board change (and its outcome line) is part of what the card shows:
    // it appears when the payload carries it and clears when the payload stops.
    pendingBoardChangeFor(item.id),
    boardChangeFeedback(item.id),
  ]);

/** A wait time that the board ticker keeps current: started times read back, wakes read as "in ...". */
function waitTime(at: number, className: string, wake: boolean): HTMLElement {
  const node = document.createElement("time");
  node.className = className;
  setTime(node, at);
  if (wake) node.textContent = untilLabel(at, Date.now());
  return node;
}

/**
 * What will end a Waiting card's wait, in small muted lines under the card text: the
 * wait note when there is one, how long the wait has run, and the three states apart —
 * a known next wake, no deadline known, or no active wait linked at all.
 */
function renderWaitLines(item: Item): HTMLElement[] {
  const wait = item.wait;
  const lines: HTMLElement[] = [];
  if (wait?.text) lines.push(el("p", { className: "card-wait-note" }, [wait.text]));
  const parts: (Node | string)[] = [];
  if (wait?.startedAt)
    parts.push("Waiting since ", waitTime(wait.startedAt, "wait-started", false));
  const state = waitState(wait);
  if (parts.length) parts.push(" · ");
  if (state === "known_wake") {
    parts.push("Next wake ", waitTime(nextWakeAt(wait) as number, "wait-wake", true));
  } else if (state === "no_deadline") {
    parts.push(NO_DEADLINE_LABEL);
  } else {
    parts.push(NO_ACTIVE_WAIT_LABEL);
  }
  lines.push(el("p", { className: "card-wait" }, parts));
  return lines;
}

/** The worker identity a card names first: the agent, else the work title. */
function workerIdentity(worker: WorkerSummary, owner: string): string {
  return workerCardIdentity(worker, owner);
}

/**
 * The one compact worker line on a card: the most relevant worker (running, then failed,
 * then latest finish), its state, and its latest progress note with relative time. Other
 * workers count only here; details list each one. No workers means no line at all. All
 * worker text is plain text nodes, never markup.
 */
function renderWorkerLine(item: Item): HTMLElement | null {
  const workers = item.workers ?? [];
  const worker = primaryWorker(workers);
  if (!worker) return null;
  // Separators are spans so the squeeze can shrink them before anything else gives.
  const sep = () => el("span", { className: "worker-sep" }, [" · "]);
  const parts: (Node | string)[] = [
    el("span", { className: "worker-name" }, [workerIdentity(worker, item.owner)]),
    sep(),
    el("span", { className: "worker-state" }, [worker.stateLabel]),
  ];
  if (worker.note) {
    parts.push(sep(), el("span", { className: "worker-note" }, [worker.note]));
  }
  if (worker.noteAt !== null) {
    const noteTime = document.createElement("time");
    noteTime.className = "worker-time";
    setTime(noteTime, worker.noteAt);
    parts.push(sep(), noteTime);
  }
  const others = workers.length - 1;
  if (others > 0) parts.push(sep(), el("span", { className: "worker-more" }, [`+${others} more`]));
  const line = el("p", { className: `card-worker is-${worker.state}` }, parts);
  line.title = [workerIdentity(worker, item.owner), worker.stateLabel, worker.note ?? ""]
    .filter(Boolean)
    .join(" · ");
  return line;
}

function renderCard(item: Item, dependencies?: DependencyState, messageCount = 0): HTMLElement {
  const meta = el("div", { className: "card-meta" }, [
    renderAvatar(item.owner),
    el("span", { className: "owner" }, [item.owner]),
  ]);
  const label = cardNumberLabel(item);
  if (label) meta.append(el("span", { className: "item-id" }, [label]));
  const fullLabel = itemLabel(item);
  if (fullLabel) meta.append(renderCopyButton(fullLabel));
  if (item.assignee) {
    meta.append(
      icon(ARROW_ICON, "assign-arrow", "sm"),
      el("span", { className: "assignee" }, [
        el("span", { className: "sr-only" }, ["assigned to "]),
        item.assignee,
      ]),
    );
  }
  const unseen = lastViewed.hasUnseen(item);
  if (unseen) {
    meta.append(
      el("span", { className: "card-unseen-dot", ariaHidden: "true" }),
      el("span", { className: "sr-only" }, ["New activity since you last looked"]),
    );
  }
  const time = document.createElement("time");
  setTime(time, item.changedAt);
  meta.append(time);

  const blocked = item.status === "planned" && plannedBlocked(dependencies);
  const pendingChange = pendingBoardChangeFor(item.id);
  const card = el(
    "article",
    {
      className: [
        "card",
        blocked ? "is-blocked" : "",
        unseen ? "has-unseen" : "",
        pendingChange ? "is-pending-change" : "",
      ]
        .filter(Boolean)
        .join(" "),
      dataset: { id: item.id, sig: signature(item, dependencies, messageCount) },
    },
    [
      el("h3", { className: "card-title" }, [
        el("button", { type: "button", className: "card-open", ariaHasPopup: "dialog" }, [
          item.title,
        ]),
      ]),
      meta,
    ],
  );
  const workerLine = renderWorkerLine(item);
  if (workerLine) card.append(workerLine);
  if (blocked) {
    card.append(
      el("p", { className: "card-blocked" }, [
        icon(LOCK_ICON, "lock-icon", "sm"),
        el("span", {}, [`Waiting on: ${waitingOnLabels(dependencies).join(", ")}`]),
      ]),
    );
  }
  if (item.status === "waiting") {
    card.append(...renderWaitLines(item));
  }
  if (answerFeedback(item.id) || (item.status === "needs_you" && item.questions.length > 0)) {
    card.append(
      renderAnswerControls({
        itemId: item.id,
        questions: item.status === "needs_you" ? item.questions : [],
        onSent: () => refresh(),
        onUncertain: () => refresh(),
      }),
    );
  }
  // A card being dragged to another column is not draggable while its change
  // is pending or sending; the fields below show that same state.
  card.draggable = pendingChange === null && !isBoardChangeInFlight(item.id);
  const changeControls = renderBoardChangeControls({
    subject: { id: item.id, status: item.status, owner: item.owner, version: item.version ?? null },
    bots: knownBots,
    // Version sourcing: the list version just loaded when it carries one, else
    // one detail read at send time. The version is read when the send starts,
    // never on drag-over, and the server refuses when it has moved since.
    resolveVersion: async () => {
      const fresh = items.find((candidate) => candidate.id === item.id);
      if (fresh?.version) return fresh.version;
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
    onPending: () => refresh(),
    onRefused: () => refresh(),
  });
  cardChangeControls.set(item.id, changeControls);
  card.append(changeControls.root);
  const foot: Node[] = [];
  if (messageCount > 0) {
    const cardLabel = fullLabel ?? item.title;
    foot.push(
      messagesPanel.badge(
        { id: item.id, owner: item.owner, number: item.number },
        messageCount,
        cardLabel,
      ),
    );
  }
  if (item.pr) {
    foot.push(
      el(
        "a",
        { className: "pr", href: item.pr.url, target: "_blank", rel: "noopener noreferrer" },
        [
          icon(PR_ICON, "pr-icon", "sm"),
          item.pr.number ? `PR #${item.pr.number}` : "Pull request",
          el("span", { className: "sr-only" }, [" (opens in a new tab)"]),
        ],
      ),
    );
  }
  if (foot.length) card.append(el("div", { className: "card-foot" }, foot));
  return card;
}

const CONTROLS: Record<Control, string> = {
  pr: "a.pr",
  open: "button.card-open",
  copy: "button.copy-id",
  answer: ".answer-text",
};

/** Notes which card control has focus, so a re-render can put it back. */
function focusSpot(): FocusSpot | null {
  const active = document.activeElement as HTMLElement | null;
  const id = active?.closest<HTMLElement>(".card")?.dataset.id;
  const column = active?.closest<HTMLElement>("section.column")?.dataset.key;
  const control = (Object.keys(CONTROLS) as Control[]).find((c) => active?.matches(CONTROLS[c]));
  return id && column && control && boardEl.contains(active) ? { id, control, column } : null;
}

/** Puts focus back after cards were moved, replaced, or removed. */
function restoreFocus(spot: FocusSpot | null, before: Element | null) {
  if (!spot || (before?.isConnected && document.activeElement === before)) return;
  const card = boardEl.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(spot.id)}"]`);
  const target = focusTarget(
    spot,
    card && {
      column: card.closest<HTMLElement>("section.column")?.dataset.key ?? spot.column,
      controls: (Object.keys(CONTROLS) as Control[]).filter((c) => card.querySelector(CONTROLS[c])),
    },
  );
  const columnHead = (key: string) =>
    boardEl.querySelector<HTMLElement>(`section[data-key="${key}"] .column-head`);
  const node =
    "card" in target
      ? card?.querySelector<HTMLElement>(CONTROLS[target.control])
      : columnHead(target.column);
  node?.focus();
  // A card inside the collapsed Done column can't take focus; use that column's heading.
  if (node && document.activeElement !== node) {
    columnHead(card?.closest<HTMLElement>("section.column")?.dataset.key ?? spot.column)?.focus();
  }
}

/** The grip handle at the start of a column header. It sits outside the Done toggle, so dragging it never collapses Done. */
function renderDragHandle(key: ColumnKey, title: string): HTMLElement {
  return el(
    "button",
    {
      type: "button",
      className: "column-drag",
      dataset: { key },
      ariaLabel: `Reorder ${title} column`,
    },
    [icon(GRIP_ICON, "drag-icon", "md")],
  );
}

/** The eye-off button at the end of a column header. It hides the column at once; focus lands on the Columns button, which brings it back. */
function renderHideButton(key: ColumnKey, title: string): HTMLElement {
  const button = el(
    "button",
    { type: "button", className: "column-hide", ariaLabel: `Hide ${title} column` },
    [icon(EYE_OFF_ICON, "hide-icon", "md")],
  );
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    saveColumnSettings(setColumnHidden(columnSettings, key, true));
    columnsButtonEl.focus();
    // The Columns button sits in the closed View menu on desktop, where it
    // cannot take focus; the View button is the visible way back to it.
    if (document.activeElement !== columnsButtonEl) viewButtonEl?.focus();
  });
  return button;
}

/** Builds a column. Planned splits into Ready and Blocked groups; Done gets a heading button that collapses its cards, and a Clear button. */
function renderSection(key: ColumnKey, title: string): HTMLElement {
  const empty = el("div", { className: "empty" }, [
    icon(STATUS_ICONS[key], "empty-icon", "lg"),
    key === "needs_you" ? "All clear" : "None",
  ]);
  const headParts = [
    icon(STATUS_ICONS[key], "status-icon", "md"),
    el("span", { className: "column-title" }, [title]),
    el("span", { className: "count" }, [
      el("span", { className: "count-value" }),
      el("span", { className: "sr-only" }, [" items"]),
    ]),
  ];
  const cards = el("div", { className: "cards" });
  if (key === "planned") {
    const blockedOpen = columnSettings.plannedBlockedOpen === true;
    const blockedList = el("div", {
      className: "cards planned-blocked-cards",
      id: "planned-blocked-cards",
    });
    blockedList.hidden = !blockedOpen;
    const blockedToggle = el(
      "button",
      {
        type: "button",
        className: "planned-group-toggle",
        ariaExpanded: String(blockedOpen),
      },
      [
        "Blocked ",
        el("span", { className: "planned-blocked-count" }, ["0"]),
        icon(CHEVRON_DOWN_ICON, "planned-chevron", "sm"),
      ],
    );
    blockedToggle.setAttribute("aria-controls", "planned-blocked-cards");
    blockedToggle.addEventListener("click", () => {
      const open = blockedList.hidden;
      blockedList.hidden = !open;
      blockedToggle.setAttribute("aria-expanded", String(open));
      saveColumnSettings(setPlannedBlockedOpen(columnSettings, open));
    });
    return el("section", { className: "column", dataset: { key } }, [
      el("h2", { className: "column-head", tabIndex: -1 }, [
        renderDragHandle(key, title),
        ...headParts,
        renderHideButton(key, title),
      ]),
      el("div", { className: "planned-group" }, [
        el("h3", { className: "planned-group-title" }, ["Ready"]),
        el("div", { className: "cards planned-ready-cards" }),
      ]),
      el("div", { className: "planned-group" }, [blockedToggle, blockedList]),
      empty,
    ]);
  }
  if (key !== "done") {
    return el("section", { className: "column", dataset: { key } }, [
      el("h2", { className: "column-head", tabIndex: -1 }, [
        renderDragHandle(key, title),
        ...headParts,
        renderHideButton(key, title),
      ]),
      cards,
      empty,
    ]);
  }
  const open = readLocal(DONE_COLLAPSED_KEY) !== "true";
  const collapsible = el("ui-collapsible" as "div", { className: "column-collapse" });
  if (open) collapsible.setAttribute("default-open", "");
  const panel = el("ui-collapsible-panel" as "div", { className: "column-body" }, [cards, empty]);
  panel.setAttribute("keep-mounted", "");
  if (!open) panel.hidden = true;
  const clear = el(
    "button",
    { type: "button", className: "column-clear", ariaLabel: "Clear done cards" },
    ["Clear"],
  );
  clear.addEventListener("click", () => {
    // Capture the ids actually rendered, not a recomputation at click time: a rendered
    // card may have just crossed the 24-hour boundary since the last render.
    const rendered = [...boardEl.querySelectorAll<HTMLElement>('section[data-key="done"] .card')]
      .map((card) => card.dataset.id ?? "")
      .filter((id) => id !== "");
    doneClear = captureDoneClear({
      at: Date.now(),
      renderedIds: rendered,
      previous: doneClear,
      store: (state) => writeLocal(DONE_CLEARED_KEY, JSON.stringify(state)),
    });
    if (loadedAt !== null) renderColumns();
  });
  collapsible.append(
    el("h2", { className: "column-head", tabIndex: -1 }, [
      renderDragHandle(key, title),
      el("ui-collapsible-trigger" as "div", { className: "column-toggle-wrap" }, [
        el("button", { type: "button", className: "column-toggle" }, [
          ...headParts,
          icon(CHEVRON_DOWN_ICON, "column-chevron", "md"),
        ]),
      ]),
      renderHideButton(key, title),
      clear,
    ]),
    panel,
  );
  collapsible.addEventListener("openchange", (event) => {
    if (event.target !== collapsible) return;
    const isOpen = (event as CustomEvent<{ value: boolean }>).detail.value;
    writeLocal(DONE_COLLAPSED_KEY, String(!isOpen));
  });
  return el("section", { className: "column", dataset: { key } }, [collapsible]);
}

function renderColumns() {
  const spot = focusSpot();
  const before = document.activeElement;
  const board = buildBoard(items, {
    now: Date.now(),
    snoozeNow: snoozedAt ?? undefined,
    bots,
    doneClear,
    columnSettings,
  });
  knownBots = board.bots;
  // Change controls for cards this load no longer carries end with their cards.
  const liveIds = new Set(items.map((item) => item.id));
  for (const id of [...cardChangeControls.keys()]) {
    if (!liveIds.has(id)) cardChangeControls.delete(id);
  }
  snoozedItems = board.snoozed;
  snoozedButtonEl.textContent = board.snoozed.length
    ? `Snoozed ${board.snoozed.length}`
    : "Snoozed";
  if (!snoozedPanelEl.hidden) renderSnoozedList();
  renderChips(board.bots, board.selected);
  // Badge counts are worked out once per render, not once per column.
  const messageCounts = recentMessageCounts(boardMessages, items, Date.now());
  // The header Messages badge counts recent messages in the same 24-hour
  // window as the card badges, and hides at zero.
  messagesPanel.setUnreadBadge(
    boardMessages.filter((message) => isRecentMessage(message.at, Date.now())).length,
  );
  const sections: HTMLElement[] = [];
  for (const column of board.columns) {
    let section = boardEl.querySelector<HTMLElement>(`section[data-key="${column.key}"]`);
    if (!section) {
      section = renderSection(column.key, column.title);
      boardEl.append(section);
    }
    section.dataset.count = String(column.items.length);
    (section.querySelector(".count-value") as HTMLElement).textContent = String(
      column.items.length,
    );
    // Card nodes are reused across a column's lists (both Planned groups included), so
    // a card whose signature is unchanged keeps its node when a refresh promotes or
    // demotes it between groups instead of being rebuilt in the other list.
    const existing = new Map<string, HTMLElement>();
    for (const card of section.querySelectorAll<HTMLElement>(".cards > .card")) {
      existing.set(card.dataset.id ?? "", card);
    }
    const fillList = (list: HTMLElement, listItems: Item[]): number => {
      const next = listItems.map((item) => {
        const dependencies = board.dependencies.get(item.id);
        const messageCount = messageCounts.get(item.id) ?? 0;
        const old = existing.get(item.id);
        if (old && old.dataset.sig === signature(item, dependencies, messageCount)) {
          const time = old.querySelector<HTMLElement>("time");
          if (time && time.dataset.ts !== String(validTime(item.changedAt) ?? "")) {
            setTime(time, item.changedAt);
          }
          return old;
        }
        return renderCard(item, dependencies, messageCount);
      });
      // Reuse unchanged nodes so focus and open panels survive a refresh.
      next.forEach((node, i) => {
        if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null);
      });
      while (list.children.length > next.length) list.lastElementChild?.remove();
      return next.length;
    };
    let renderedCount: number;
    if (column.key === "planned") {
      const groups = partitionPlanned(column.items, board.dependencies);
      renderedCount =
        fillList(section.querySelector(".planned-ready-cards") as HTMLElement, groups.ready) +
        fillList(section.querySelector(".planned-blocked-cards") as HTMLElement, groups.blocked);
      (section.querySelector(".planned-blocked-count") as HTMLElement).textContent = String(
        groups.blocked.length,
      );
      const blockedOpen = columnSettings.plannedBlockedOpen === true;
      (section.querySelector(".planned-blocked-cards") as HTMLElement).hidden = !blockedOpen;
      (section.querySelector(".planned-group-toggle") as HTMLElement).setAttribute(
        "aria-expanded",
        String(blockedOpen),
      );
    } else {
      renderedCount = fillList(section.querySelector(".cards") as HTMLElement, column.items);
    }
    (section.querySelector(".empty") as HTMLElement).hidden = renderedCount > 0;
    sections.push(section);
  }
  // Take hidden columns out of the DOM, then put the sections in board order, moving
  // only the ones out of place. A drag in progress keeps the DOM where it is, so a
  // refresh cannot cancel or scramble it; the drop re-renders with the new order.
  if (!columnDrag) {
    const visible = new Set(board.columns.map((column) => column.key));
    for (const section of columnSections()) {
      if (!visible.has((section.dataset.key ?? "") as ColumnKey)) section.remove();
    }
    let after: Element | null = null;
    for (const section of sections) {
      if ((after ? after.nextElementSibling : boardEl.firstElementChild) !== section) {
        if (after) after.after(section);
        else boardEl.prepend(section);
      }
      after = section;
    }
  }
  boardEl.setAttribute("aria-busy", "false");
  fitWorkerLines();
  // A render during a drag may have moved the geometry: re-measure and re-mark the
  // slot from the current pointer position. The drop still commits the marked slot.
  if (columnDrag?.dragging) updateColumnInsertion(columnDrag, columnDrag.lastX, columnDrag.lastY);
  restoreFocus(spot, before);
  // Decisions is optional: its update runs last and can never break this render.
  try {
    decisionsView?.update();
  } catch {
    // The view itself also guards its update; this keeps the board rendering regardless.
  }
  // Search results refresh the same way: an open panel re-renders from the new
  // loaded list, and a failure here never breaks the board render.
  try {
    searchView?.update();
  } catch {
    // The view itself also guards its update; this keeps the board rendering regardless.
  }
  // Stale refreshes the same way: an open list re-renders from the new loaded
  // list, and a failure here never breaks the board render.
  try {
    staleView?.update();
  } catch {
    // The view itself also guards its update; this keeps the board rendering regardless.
  }
  // The workers-without-a-card count refreshes the same way, from the report
  // this payload carried. A failure here never breaks the board render.
  try {
    orphansView?.update();
  } catch {
    // The view itself also guards its update; this keeps the board rendering regardless.
  }
}

/**
 * The ellipsis width measured in the name's rendered font (canvas
 * measureText on the name element's computed font), cached per font string.
 * The cache clears when fonts finish loading, since the same computed font
 * can gain different glyph metrics then; a resize does not change the
 * computed font, so it never invalidates the measurement.
 */
let ellipsisContext: CanvasRenderingContext2D | null | undefined;
function measureEllipsis(font: string): number {
  if (ellipsisContext === undefined) {
    ellipsisContext = document.createElement("canvas").getContext("2d");
  }
  if (!ellipsisContext) return 0;
  ellipsisContext.font = font;
  return ellipsisContext.measureText("…").width;
}
const ellipsisMeasurer = createEllipsisMeasurer(measureEllipsis);
if (document.fonts?.ready) {
  void document.fonts.ready.then(() => {
    ellipsisMeasurer.clear();
    fitWorkerLines();
  });
}

/**
 * Whether the one-line layout truncates the agent name below the readable
 * floor, measured live: fractional box and text widths from layout ranges,
 * plus the ellipsis width measured in the rendered font. The decision
 * itself lives in worker-fit.ts so it can be tested without a browser.
 */
function isNameBelowFloor(name: HTMLElement): boolean {
  const node = name.firstChild;
  const text = name.textContent ?? "";
  if (!node || node.nodeType !== 3 || text.length === 0) return false;
  const range = document.createRange();
  const widthOfPrefix = (count: number): number => {
    range.setStart(node, 0);
    range.setEnd(node, count);
    return range.getBoundingClientRect().width;
  };
  const style = getComputedStyle(name);
  const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const rootPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 15;
  return nameBelowFloor({
    boxWidthPx: name.getBoundingClientRect().width,
    textWidthPx: widthOfPrefix(text.length),
    ellipsisWidthPx: ellipsisMeasurer.widthFor(font),
    rootFontPx: rootPx,
    widthOfPrefix,
    totalChars: text.length,
  });
}

/**
 * Keeps every worker line inside its card: a line that still overflows after the note
 * and name shrink (long state words, long times, the count suffix), or whose name
 * truncates below the readable floor, wraps to the three-row grid in the card instead
 * of clipping fixed fields past the edge or collapsing the name to one letter.
 * Measured live on each render and resize; ordinary shapes never overflow and never wrap.
 */
function fitWorkerLines(): void {
  for (const line of boardEl.querySelectorAll<HTMLElement>(".card-worker")) {
    line.classList.remove("is-wrapped");
    const name = line.querySelector<HTMLElement>(".worker-name");
    if (line.scrollWidth > line.clientWidth + 1 || (name && isNameBelowFloor(name))) {
      line.classList.add("is-wrapped");
    }
  }
}

window.addEventListener("resize", fitWorkerLines);

function renderChip(name: string): HTMLElement {
  const toggle = document.createElement("ui-toggle");
  toggle.setAttribute("value", name);
  toggle.append(el("button", { type: "button", className: "chip" }, [renderAvatar(name), name]));
  return toggle;
}

/** Shows one chip per bot after All, reusing chips so focus stays put, and presses the chosen ones. */
function renderChips(names: string[], selected: string[]) {
  shownBots = selected;
  const allChip = filterEl.querySelector<HTMLElement>(`ui-toggle[value="${ALL_BOTS}"]`);
  const chips = new Map<string, HTMLElement>();
  for (const chip of filterEl.querySelectorAll<HTMLElement>("ui-toggle")) {
    if (chip !== allChip) chips.set(chip.getAttribute("value") ?? "", chip);
  }
  let lostFocus = false;
  for (const [name, chip] of chips) {
    if (names.includes(name)) continue;
    lostFocus ||= chip.contains(document.activeElement);
    chip.remove();
  }
  let after: Element | null = allChip;
  for (const name of names) {
    const chip = chips.get(name) ?? renderChip(name);
    if (after?.nextElementSibling !== chip) (after as Element).after(chip);
    after = chip;
  }
  pressChips(selected);
  if (lostFocus) allChip?.querySelector("button")?.focus();
}

function pressChips(selected: string[]) {
  const value = selected.length ? selected : [ALL_BOTS];
  if (filterEl.value?.join("\n") !== value.join("\n")) filterEl.value = value;
}

function tick() {
  const now = Date.now();
  for (const time of document.querySelectorAll<HTMLElement>("time[data-ts]")) {
    time.textContent = time.classList.contains("wait-wake")
      ? untilLabel(Number(time.dataset.ts), now)
      : time.classList.contains("snoozed-return")
        ? (snoozedListLabel({ snoozedUntil: Number(time.dataset.ts) }, now) ?? "")
        : timeLabel(Number(time.dataset.ts), now);
  }
  if (loadedAt === null) {
    updatedEl.textContent = failedAt ? "Not loaded" : "Loading";
  } else {
    const seconds = Math.max(0, Math.floor((now - loadedAt) / 1000));
    updatedEl.textContent = `Updated ${seconds}s ago`;
  }
  updatedEl.classList.toggle("is-stale", failedAt !== null);
}

function showError(message: string | null) {
  alertEl.hidden = message === null;
  if (message === null) return;
  alertEl.replaceChildren(
    el("strong", {}, [
      loadedAt ? "Can't refresh. Showing the last good data." : "Can't load items.",
    ]),
    el("span", {}, [message]),
  );
}

let savedNoticeTimer: ReturnType<typeof setTimeout> | undefined;

/** Shows the saved notice on its own line, so a board refresh (warning) never clears it. */
function showSavedNotice(message: string) {
  savedNoticeEl.hidden = false;
  savedNoticeEl.textContent = message;
  clearTimeout(savedNoticeTimer);
  savedNoticeTimer = setTimeout(() => {
    savedNoticeEl.hidden = true;
  }, 10_000);
}

function showWarning(message: unknown) {
  const text = typeof message === "string" ? message.trim() : "";
  noticeEl.hidden = text === "";
  noticeEl.textContent = text;
}

let timer: ReturnType<typeof setTimeout> | undefined;
let refreshing = false;
/** A refresh asked for mid-read (such as right after a save) runs again once this read settles. */
let trailingRefresh = false;

/** Busy state for the header refresh button, shown for manual and periodic reads alike. */
function setRefreshBusy(busy: boolean) {
  refreshButtonEl.disabled = busy;
  refreshButtonEl.classList.toggle("is-busy", busy);
}

/** Whether the tab is hidden right now. Read live at each check, because a read in flight can span a hide. */
function tabIsHidden() {
  return document.visibilityState === "hidden";
}

async function refresh() {
  // While hidden, no new read starts. A refresh asked for now (the timer, the
  // refresh button, or a save callback) merges into the one refresh that runs
  // when the tab becomes visible again, so it is queued rather than immediate.
  if (tabIsHidden()) return;
  if (refreshing) {
    trailingRefresh = true;
    return;
  }
  refreshing = true;
  setRefreshBusy(true);
  clearTimeout(timer);
  const startedAt = Date.now();
  try {
    const response = await fetch("/api/items", { cache: "no-store" });
    let body: ItemsResponse;
    try {
      body = (await response.json()) as ItemsResponse;
    } catch {
      throw new Error(`The board server answered ${response.status} without JSON.`);
    }
    if (!body.ok) throw new Error(body.error);
    items = body.items;
    // Pending board changes ride this payload; a record it no longer carries
    // has landed, been superseded, or expired server-side, so its card clears.
    setPendingBoardChanges(body.pendingBoardChanges);
    loadedAt = body.fetchedAt;
    snoozedAt = body.fetchedAt;
    // Absent on early payloads until the comparison lands; the view reads
    // that as checking, never as zero orphans.
    orphanReport = body.orphans;
    failedAt = null;
    showError(null);
    showWarning(body.warning);
    // The board paints first. Messages ride the same cycle but arrive separately, so a
    // slow inbox read never delays the board; loadMessages updates badges when they land.
    renderColumns();
    void loadMessages();
  } catch (error) {
    failedAt = Date.now();
    const message =
      error instanceof TypeError ? "The board server is not reachable." : (error as Error).message;
    showError(message);
    void loadMessages();
  } finally {
    refreshing = false;
    setRefreshBusy(false);
  }
  tick();
  if (trailingRefresh) {
    trailingRefresh = false;
    void refresh();
    return;
  }
  // A read that was in flight when the tab hid may finish here, but it must not
  // restart the periodic timer while hidden. Becoming visible runs one refresh
  // and that refresh schedules the next timer as usual.
  if (!tabIsHidden()) {
    timer = setTimeout(refresh, nextPollDelay(startedAt, Date.now(), POLL_MS));
  }
}

// Manual refresh uses the same path as the periodic timer. A click while a read is
// already in flight starts no second one (and queues no trailing read either).
refreshButtonEl.addEventListener("click", () => {
  if (refreshing) return;
  void refresh();
});

/**
 * Reads recent bot messages on the board's own refresh cycle, keeping the last good list on
 * failure. This never blocks the board: it runs after the board paints, then refreshes the
 * panel (while open) and the card badges into place when the list changes. A retained
 * board whose items refresh failed likewise gets fresh badge counts, expiry included, on
 * the next successful items refresh, which re-renders the counts against the new now.
 */
async function loadMessages() {
  // Messages ride the refresh cycle, so the same hidden rule applies: no new
  // messages read starts while hidden, and the refresh on return reads then.
  if (tabIsHidden()) return;
  const before = JSON.stringify(boardMessages);
  try {
    const response = await fetch("/api/messages", { cache: "no-store" });
    const body = (await response.json().catch(() => null)) as MessagesResponse | null;
    if (body?.ok) {
      boardMessages = body.messages;
      messagesFailed = false;
    } else {
      messagesFailed = true;
    }
  } catch {
    messagesFailed = true;
  }
  if (messagesPanel.isOpen()) messagesPanel.render();
  if (loadedAt !== null && JSON.stringify(boardMessages) !== before) renderColumns();
}

/**
 * The Messages panel and its wiring (header button, badge clicks, close paths, filter
 * state) live in messages-panel.ts so tests can drive the real handlers. The board
 * supplies the current messages, items, and read trigger; the panel renders from them.
 */
const messagesPanel = createMessagesPanel({
  button: messagesButtonEl,
  panel: messagesPanelEl,
  backdrop: messagesBackdropEl,
  close: messagesCloseEl,
  filterBar: messagesFilterEl,
  filterLabel: messagesFilterLabelEl,
  clear: messagesClearEl,
  state: messagesStateEl,
  list: messagesListEl,
  getMessages: () => boardMessages,
  getItems: () => items,
  isFailed: () => messagesFailed,
  loadMessages: () => void loadMessages(),
});

function setBots(next: string[]) {
  bots = next;
  shownBots = next;
  writeLocal(BOTS_KEY, JSON.stringify(next));
  const search = withBotParam(location.search, next);
  history.replaceState(null, "", `${location.pathname}${search}${location.hash}`);
  if (loadedAt !== null) renderColumns();
  tick();
}

/** Re-renders the loaded board in place, for a details load that just cleared a card's dot. */
function rerenderBoard() {
  if (loadedAt !== null) renderColumns();
}

/**
 * Opens a chain prerequisite by its item id. The loaded card is used when the client list
 * has it; when it does not, a stub from the resolved prerequisite still opens that id, so
 * the click never waits for the client list to catch up with the server read.
 */
function openPrerequisite(prerequisite: ResolvedDependency) {
  const target = chainOpenTarget(items, prerequisite);
  openDetail(
    target,
    statusDisplayLabel(target.status),
    () => refresh(),
    openPrerequisite,
    items,
    () => rerenderBoard(),
  );
}

// A click anywhere on a card opens its details, except on the PR link, the item ID (which
// stays selectable so it can be copied), its copy button, its answer controls, or its
// message badge.
boardEl.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  if (
    target.closest(
      "a, .item-id, .copy-id, .answer-controls, .card-message-badge, .board-change-controls",
    ) ||
    window.getSelection()?.toString()
  )
    return;
  const card = target.closest<HTMLElement>(".card");
  const id = card?.dataset.id;
  if (!card || !id) return;
  const button = card.querySelector<HTMLElement>("button.card-open");
  button?.focus();
  const item = items.find((i) => i.id === id);
  if (item)
    openDetail(
      item,
      COLUMNS.find((c) => c.key === item.status)?.title ?? item.status,
      () => refresh(),
      openPrerequisite,
      items,
      () => rerenderBoard(),
    );
});

function columnSections(): HTMLElement[] {
  return [...boardEl.querySelectorAll<HTMLElement>("section.column")];
}

/** Saves the shared column settings and shows them at once. This is the only place the stored settings are written, apart from the one-time migration on load. */
function saveColumnSettings(next: ColumnSettings) {
  columnSettings = next;
  writeLocal(COLUMN_SETTINGS_KEY, JSON.stringify(next));
  if (loadedAt !== null) renderColumns();
}

/**
 * Saves a newly arranged visible order merged into the full saved order, so hidden and
 * currently absent columns keep their slots and return to them when shown again.
 */
function applyColumnOrder(nextVisible: string[]) {
  saveColumnSettings({
    ...columnSettings,
    order: mergeVisibleOrder(columnSettings.order, nextVisible),
  });
}

/** Rebuilds the Columns picker list from every column the board can show, checked means shown. */
function renderColumnsPicker() {
  columnsListEl.replaceChildren(
    ...COLUMNS.map(({ key, title }) => {
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = !columnSettings.hidden.includes(key);
      input.addEventListener("change", () => {
        saveColumnSettings(setColumnHidden(columnSettings, key, !input.checked));
      });
      return el("label", { className: "column-choice" }, [input, el("span", {}, [title])]);
    }),
  );
}

/** Rebuilds the Hide bots picker list from every known bot, checked means hidden. */
function renderHideBotsPicker() {
  hideBotsListEl.replaceChildren(
    ...knownBots.map((name) => {
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = columnSettings.hiddenBots.includes(name);
      input.addEventListener("change", () => {
        saveColumnSettings(setBotHidden(columnSettings, name, input.checked));
      });
      return el("label", { className: "column-choice" }, [input, el("span", {}, [name])]);
    }),
  );
}

/**
 * The Snoozed list: each snoozed card with its owner, status, and return time, soonest
 * return first. It only fills its own panel, so opening and closing it leaves the board
 * beneath it exactly as it was. Rows come from the last board snapshot, the same one
 * that hid them from the columns, so a return time that passes between refreshes reads
 * as overdue here instead of dropping the row while the board still hides the card.
 */
function renderSnoozedList() {
  const now = Date.now();
  const rows: HTMLElement[] = [];
  for (const item of snoozedItems) {
    if (item.snoozedUntil === null) continue;
    const label = snoozedListLabel(item, now);
    if (label === null) continue;
    const returns = document.createElement("time");
    returns.className = "snoozed-return";
    setTime(returns, item.snoozedUntil);
    returns.textContent = label;
    const metaParts: (Node | string)[] = [
      renderAvatar(item.owner),
      el("span", { className: "owner" }, [item.owner]),
    ];
    const shortLabel = cardNumberLabel(item);
    if (shortLabel) metaParts.push(el("span", { className: "item-id" }, [shortLabel]));
    metaParts.push(el("span", { className: "snoozed-status" }, [statusDisplayLabel(item.status)]));
    metaParts.push(returns);
    rows.push(
      el("div", { className: "snoozed-row" }, [
        el("p", { className: "snoozed-title" }, [item.title]),
        el("div", { className: "card-meta snoozed-meta" }, metaParts),
      ]),
    );
  }
  snoozedListEl.replaceChildren(
    ...(rows.length ? rows : [el("p", { className: "snoozed-empty" }, ["No snoozed cards"])]),
  );
}

interface Picker {
  panel: HTMLElement;
  button: HTMLButtonElement;
  list: HTMLElement;
  close: (returnFocus: boolean) => void;
  isOpen: () => boolean;
}

const pickers: Picker[] = [];
let pickerListenersInstalled = false;

/** Places a panel under its button, clamped inside the viewport. The panel CSS bounds its height and scrolls the list. */
function positionPicker(panel: HTMLElement, button: HTMLElement) {
  const rect = button.getBoundingClientRect();
  panel.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
  panel.style.top = `${rect.bottom + 8}px`;
  panel.hidden = false;
  const box = panel.getBoundingClientRect();
  panel.style.top = `${Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - box.height - 8))}px`;
  panel.style.right = `${Math.max(
    8,
    Math.min(window.innerWidth - rect.right, Math.max(8, window.innerWidth - box.width - 8)),
  )}px`;
}

/**
 * One shared picker behavior for Columns and Hide bots: the button toggles its panel,
 * opening one closes the others, Escape closes at document level wherever focus is,
 * and a press outside closes too. The outside press is heard in the capture phase, so
 * it still fires when the press starts on a column grip, whose own handler stops the
 * event later on.
 */
function createPicker(config: {
  panel: HTMLElement;
  button: HTMLButtonElement;
  list: HTMLElement;
  render: () => void;
  /** Runs when this picker opens, before it renders, so the caller can close any other overlay view first. */
  onOpen?: () => void;
}): Picker {
  const picker: Picker = {
    panel: config.panel,
    button: config.button,
    list: config.list,
    isOpen: () => !config.panel.hidden,
    close: (returnFocus: boolean) => {
      if (config.panel.hidden) return;
      config.panel.hidden = true;
      if (returnFocus) {
        config.button.focus();
        // On desktop the picker buttons sit in the closed View menu, where
        // they cannot take focus; the View button is the visible way back.
        if (document.activeElement !== config.button) viewButtonEl?.focus();
      }
    },
  };
  pickers.push(picker);
  config.button.addEventListener("click", () => {
    if (!config.panel.hidden) {
      picker.close(true);
      return;
    }
    for (const other of pickers) {
      if (other !== picker) other.close(false);
    }
    config.onOpen?.();
    config.render();
    positionPicker(config.panel, config.button);
    const first = config.list.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (first) first.focus();
    else config.panel.focus();
  });
  if (!pickerListenersInstalled) {
    pickerListenersInstalled = true;
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      const open = pickers.find((candidate) => candidate.isOpen());
      if (!open) return;
      event.preventDefault();
      open.close(true);
    });
    document.addEventListener(
      "pointerdown",
      (event) => {
        const target = event.target as Node;
        for (const candidate of pickers) {
          if (
            candidate.isOpen() &&
            !candidate.panel.contains(target) &&
            !candidate.button.contains(target)
          )
            candidate.close(false);
        }
      },
      true,
    );
  }
  return picker;
}

createPicker({
  panel: columnsPanelEl,
  button: columnsButtonEl,
  list: columnsListEl,
  render: renderColumnsPicker,
});
createPicker({
  panel: hideBotsPanelEl,
  button: hideBotsButtonEl,
  list: hideBotsListEl,
  render: renderHideBotsPicker,
});
/** The Snoozed picker, kept so peer overlay views can close it through the shared hook. */
let snoozedPicker: Picker | null = null;
snoozedPicker = createPicker({
  panel: snoozedPanelEl,
  button: snoozedButtonEl,
  list: snoozedListEl,
  render: renderSnoozedList,
  onOpen: () => closePeerViews(),
});

/**
 * The View menu holding the Columns, Hide bots and Snoozed buttons on desktop.
 * It is created after the pickers, so a click on a menu item runs the picker's
 * own handler first and this menu's close second, leaving the picker's focus
 * where it landed. Kept so peer overlay views can close it through the shared hook.
 */
let viewMenu: ViewMenu | null = null;
if (viewButtonEl && viewMenuEl) {
  viewMenu = createViewMenu({
    button: viewButtonEl,
    menu: viewMenuEl,
    onOpen: () => closePeerViews(),
    escapeEnabled: () => !pickers.some((candidate) => candidate.isOpen()),
  });
}

function clearDropIndicator() {
  for (const node of boardEl.querySelectorAll(".column.drop-before, .column.drop-after")) {
    node.classList.remove("drop-before", "drop-after");
  }
}

/**
 * Works out where a drag would land and marks it. Rects are read live on every call, so
 * a refresh during the drag cannot leave stale geometry behind.
 */
function updateColumnInsertion(drag: ColumnDrag, clientX: number, clientY: number) {
  const rects = columnSections().map((section) => {
    const rect = section.getBoundingClientRect();
    return {
      key: section.dataset.key ?? "",
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
  });
  const slot = insertionSlot(rects, drag.key, clientX, clientY);
  drag.insertIndex = slot.index;
  clearDropIndicator();
  if (slot.targetKey) {
    columnSections()
      .find((section) => section.dataset.key === slot.targetKey)
      ?.classList.add(slot.before ? "drop-before" : "drop-after");
  }
}

let dragFrameId: number | null = null;

/** Scrolls toward a held pointer at a scroll edge. Returns true when anything moved. */
function dragEdgeScroll(drag: ColumnDrag): boolean {
  let scrolled = false;
  const rect = boardEl.getBoundingClientRect();
  if (boardEl.scrollWidth > boardEl.clientWidth) {
    if (drag.lastX >= rect.left && drag.lastX < rect.left + 56 && boardEl.scrollLeft > 0) {
      boardEl.scrollLeft -= 16;
      scrolled = true;
    } else if (
      drag.lastX <= rect.right &&
      drag.lastX > rect.right - 56 &&
      boardEl.scrollLeft < boardEl.scrollWidth - boardEl.clientWidth
    ) {
      boardEl.scrollLeft += 16;
      scrolled = true;
    }
  }
  const sections = columnSections();
  const firstTop = sections[0]?.getBoundingClientRect().top;
  const multiRow =
    firstTop !== undefined &&
    sections.some((section) => Math.abs(section.getBoundingClientRect().top - firstTop) > 4);
  if (multiRow && document.documentElement.scrollHeight > window.innerHeight) {
    if (drag.lastY < 56) {
      window.scrollBy(0, -16);
      scrolled = true;
    } else if (drag.lastY > window.innerHeight - 56) {
      window.scrollBy(0, 16);
      scrolled = true;
    }
  }
  return scrolled;
}

/**
 * Runs every frame while a drag is held still: edge scrolling, then a fresh measure
 * from live rects at the current pointer position. Measuring every frame (not only
 * after a scroll or a move) means a refresh render that changes geometry mid-drag
 * re-marks the slot at once, even with the pointer stationary away from any edge.
 */
function dragScrollLoop() {
  dragFrameId = null;
  const drag = columnDrag;
  if (!drag?.dragging) return;
  dragEdgeScroll(drag);
  updateColumnInsertion(drag, drag.lastX, drag.lastY);
  dragFrameId = requestAnimationFrame(dragScrollLoop);
}

function startDragScrollLoop() {
  if (dragFrameId === null) dragFrameId = requestAnimationFrame(dragScrollLoop);
}

function stopDragScrollLoop() {
  if (dragFrameId !== null) {
    cancelAnimationFrame(dragFrameId);
    dragFrameId = null;
  }
}

/**
 * Ends a drag. A drop commits the slot already marked in `insertIndex`; it is never
 * recomputed from the release position, so post-scroll pointer positions cannot move
 * the landing spot. A cancel saves nothing.
 */
function endColumnDrag(drop: boolean) {
  const drag = columnDrag;
  if (!drag) return;
  columnDrag = null;
  stopDragScrollLoop();
  clearDropIndicator();
  boardEl.classList.remove("is-dragging-column");
  drag.section.classList.remove("is-dragging");
  try {
    drag.handle.releasePointerCapture(drag.pointerId);
  } catch {
    // Capture was already released.
  }
  if (!drop || !drag.dragging || drag.insertIndex === null) return;
  const keys = columnSections()
    .map((section) => section.dataset.key ?? "")
    .filter((key) => key !== "");
  const ordered = moveColumnKey(keys, drag.key, drag.insertIndex);
  if (ordered.join("\n") !== keys.join("\n")) applyColumnOrder(ordered);
}

// Dragging starts at the grip only. preventDefault keeps the drag from selecting text,
// and stopping the event keeps it away from card opening and the Done toggle.
boardEl.addEventListener("pointerdown", (event) => {
  // Only the pointer that starts a drag drives it; later pointers are ignored.
  if (columnDrag) return;
  const handle = (event.target as HTMLElement).closest<HTMLElement>(".column-drag");
  const section = handle?.closest<HTMLElement>("section.column");
  const key = section?.dataset.key;
  if (!handle || !section || !key) return;
  event.preventDefault();
  event.stopPropagation();
  columnDrag = {
    key,
    handle,
    section,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    lastX: event.clientX,
    lastY: event.clientY,
    dragging: false,
    insertIndex: null,
  };
  try {
    handle.setPointerCapture(event.pointerId);
  } catch {
    // The pointer already ended; window listeners below still track this drag.
  }
});

window.addEventListener(
  "pointermove",
  (event) => {
    const drag = columnDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    if (!drag.dragging && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4)
      return;
    if (!drag.dragging) {
      drag.dragging = true;
      boardEl.classList.add("is-dragging-column");
      drag.section.classList.add("is-dragging");
      startDragScrollLoop();
    }
    event.preventDefault();
    updateColumnInsertion(drag, event.clientX, event.clientY);
  },
  { passive: false },
);

window.addEventListener("pointerup", (event) => {
  const drag = columnDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  // The marked slot is committed as it stands; the release position is not recomputed.
  endColumnDrag(true);
});

window.addEventListener("pointercancel", (event) => {
  if (columnDrag?.pointerId === event.pointerId) endColumnDrag(false);
});

window.addEventListener("lostpointercapture", (event) => {
  if (columnDrag?.pointerId === event.pointerId) endColumnDrag(false);
});

// A grip click never reaches the Done toggle or a card.
boardEl.addEventListener(
  "click",
  (event) => {
    if ((event.target as HTMLElement).closest(".column-drag")) {
      event.preventDefault();
      event.stopPropagation();
    }
  },
  true,
);

function clearCardDropHighlights() {
  for (const section of boardEl.querySelectorAll(".column.drop-target-change")) {
    section.classList.remove("drop-target-change");
  }
}

/**
 * Card drag by HTML5 drag-and-drop, separate from the pointer drag that
 * reorders columns: dropping a card on another status column starts the same
 * board-change request its status field sends (prompt included), and the card
 * itself stays put until a board load shows the target. Dropping on its own
 * column sends nothing. Nothing here fetches: the version is read once, when
 * a confirmed drop actually sends.
 */
boardEl.addEventListener("dragstart", (event) => {
  const dragEvent = event as DragEvent;
  const target = event.target as HTMLElement;
  // Controls keep their own presses: a drag starts from the card, not from a
  // link, an answer box, or the change fields.
  if (
    target.closest("a, .copy-id, .answer-controls, .board-change-controls, select, textarea, input")
  ) {
    dragEvent.preventDefault();
    return;
  }
  const card = target.closest<HTMLElement>(".card");
  const id = card?.dataset.id;
  const item = id ? items.find((candidate) => candidate.id === id) : undefined;
  if (!card || !id || !item) return;
  if (pendingBoardChangeFor(id) !== null || isBoardChangeInFlight(id)) {
    dragEvent.preventDefault();
    return;
  }
  cardDragId = id;
  card.classList.add("is-dragging-card");
  if (dragEvent.dataTransfer) {
    dragEvent.dataTransfer.effectAllowed = "move";
    try {
      dragEvent.dataTransfer.setData("text/plain", id);
    } catch {
      // No data transfer to write to; the tracked id above still drives the drop.
    }
  }
});

boardEl.addEventListener("dragover", (event) => {
  if (!cardDragId) return;
  const dragEvent = event as DragEvent;
  const item = items.find((candidate) => candidate.id === cardDragId);
  const section = (event.target as HTMLElement).closest<HTMLElement>("section.column");
  const key = section?.dataset.key ?? "";
  if (!item || !section || boardChangeDropTarget(item, key) === null) {
    clearCardDropHighlights();
    return;
  }
  dragEvent.preventDefault();
  if (dragEvent.dataTransfer) dragEvent.dataTransfer.dropEffect = "move";
  clearCardDropHighlights();
  section.classList.add("drop-target-change");
});

boardEl.addEventListener("dragleave", (event) => {
  const section = (event.target as HTMLElement).closest<HTMLElement>("section.column");
  const related = (event as DragEvent).relatedTarget as Node | null;
  if (section && related && !section.contains(related)) {
    section.classList.remove("drop-target-change");
  }
});

boardEl.addEventListener("drop", (event) => {
  const id = cardDragId;
  if (!id) return;
  const item = items.find((candidate) => candidate.id === id);
  const section = (event.target as HTMLElement).closest<HTMLElement>("section.column");
  const key = section?.dataset.key ?? "";
  const target = item ? boardChangeDropTarget(item, key) : null;
  clearCardDropHighlights();
  cardDragId = null;
  boardEl
    .querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"]`)
    ?.classList.remove("is-dragging-card");
  if (!target) return;
  event.preventDefault();
  cardChangeControls.get(id)?.requestTarget(target);
});

boardEl.addEventListener("dragend", () => {
  const id = cardDragId;
  cardDragId = null;
  clearCardDropHighlights();
  if (id) {
    boardEl
      .querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"]`)
      ?.classList.remove("is-dragging-card");
  }
});

// The grip is a button, so the keyboard moves its column one place at a time too.
boardEl.addEventListener("keydown", (event) => {
  const handle = (event.target as HTMLElement).closest<HTMLElement>(".column-drag");
  const key = handle?.dataset.key;
  if (!handle || !key) return;
  const step =
    event.key === "ArrowLeft" || event.key === "ArrowUp"
      ? -1
      : event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : 0;
  if (!step) return;
  event.preventDefault();
  const keys = columnSections()
    .map((section) => section.dataset.key ?? "")
    .filter((candidate) => candidate !== "");
  const from = keys.indexOf(key);
  if (from < 0) return;
  const to = Math.max(0, Math.min(keys.length - 1, from + step));
  if (to === from) return;
  applyColumnOrder(moveColumnKey(keys, key, to));
  columnSections()
    .find((section) => section.dataset.key === key)
    ?.querySelector<HTMLElement>(".column-drag")
    ?.focus();
});

filterEl.addEventListener("valuechange", (event) => {
  const pressed = (event as CustomEvent<{ value: string[] }>).detail.value ?? [];
  event.preventDefault();
  setBots(chipsToBots(shownBots, pressed));
  // The group puts its old value back after a canceled change, so press the chips after that.
  queueMicrotask(() => pressChips(shownBots));
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    clearTimeout(timer);
    timer = undefined;
    return;
  }
  if (document.visibilityState === "visible") refresh();
});

initNewCard(
  (message) => {
    showSavedNotice(message);
    refresh();
  },
  () => refresh(),
);

/**
 * The one peer-switch hook: opening any header view (decisions, stale,
 * snoozed, search, workers, the View menu) closes the others through their own
 * close-and-restore, so the board comes back exactly once and no peer
 * button is left disabled trapping the user in the open view. Each close
 * is a no-op when its view is not open, including the opener itself, which
 * calls this before it opens.
 */
function closePeerViews(): void {
  decisionsView?.close();
  staleView?.close();
  orphansView?.close();
  searchView?.close();
  snoozedPicker?.close(false);
  viewMenu?.close(false);
}

/** Disables the header controls a full overlay view replaces, closing any open picker. Shared by decisions and orphans. */
function setViewControlsDisabled(disabled: boolean) {
  filterEl.toggleAttribute("disabled", disabled);
  for (const chip of filterEl.querySelectorAll<HTMLButtonElement>("button")) {
    chip.disabled = disabled;
  }
  columnsButtonEl.disabled = disabled;
  hideBotsButtonEl.disabled = disabled;
  // The View button stays enabled while a peer overlay is open, so opening it
  // closes the peer through the shared hook instead of forcing close-first.
  if (disabled) {
    for (const picker of pickers) picker.close(false);
    viewMenu?.close(false);
  }
}

/** The board state a full overlay view snapshots on open and restores on close. Shared by decisions and orphans. */
function captureBoardViewState(): BoardViewState {
  return {
    bots: [...bots],
    columnSettings,
    boardScrollLeft: boardEl.scrollLeft,
    boardScrollTop: boardEl.scrollTop,
    windowScrollY: window.scrollY,
    focusedCardId:
      (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".card")?.dataset.id ??
      null,
  };
}

/** Puts a snapshot back: settings first, a re-render, then focus before scroll (see restoreBoardPosition). Shared by decisions and orphans. */
function applyBoardViewState(snapshot: BoardViewSnapshot) {
  const restored = restoredBoardState(snapshot);
  bots = restored.bots;
  shownBots = restored.bots;
  columnSettings = restored.columnSettings;
  if (loadedAt !== null) renderColumns();
  // Focus lands first and every scroll after it: focusing the saved
  // card scrolls the board to it on both axes, so the saved position
  // must be set after the focus to survive.
  restoreBoardPosition(restored, {
    focusCard: () => {
      if (restored.focusedCardId) {
        boardEl
          .querySelector<HTMLElement>(
            `.card[data-id="${CSS.escape(restored.focusedCardId)}"] button.card-open`,
          )
          ?.focus();
      }
    },
    scrollBoard: (left, top) => {
      boardEl.scrollLeft = left;
      boardEl.scrollTop = top;
    },
    scrollWindow: (y) => window.scrollTo(0, y),
  });
}

// Decisions is an optional add-on view: a failure to start it leaves the board working without it.
try {
  decisionsView = initDecisions({
    getItems: () => items,
    boardEl,
    openItem: (item) => openDetailReadOnly(readOnlyDetail(item, items)),
    setControlsDisabled: setViewControlsDisabled,
    onOpen: () => closePeerViews(),
    captureState: captureBoardViewState,
    applyState: applyBoardViewState,
  });
} catch (error) {
  console.error(
    `[orca-board] decisions view unavailable: ${error instanceof Error ? error.message : String(error)}`,
  );
}

// Workers without a card is an optional add-on like Decisions: a failure to start it leaves the board working without it.
try {
  orphansView = initOrphans({
    getReport: () => orphanReport,
    boardEl,
    setControlsDisabled: setViewControlsDisabled,
    closeOtherViews: () => closePeerViews(),
    captureState: captureBoardViewState,
    applyState: applyBoardViewState,
  });
} catch (error) {
  console.error(
    `[orca-board] orphans view unavailable: ${error instanceof Error ? error.message : String(error)}`,
  );
}

// Search is an optional add-on like Decisions: a failure to start it leaves the board working without it.
try {
  searchView = initSearch({
    getItems: () => items,
    openItem: (item) =>
      openDetail(item, statusDisplayLabel(item.status), () => refresh(), openPrerequisite, items),
    onOpen: () => closePeerViews(),
  });
} catch (error) {
  console.error(
    `[orca-board] search unavailable: ${error instanceof Error ? error.message : String(error)}`,
  );
}

// Stale is an optional add-on like Decisions: a failure to start it leaves the board working without it.
try {
  staleView = initStale({
    getItems: () => items,
    boardEl,
    openItem: (item) =>
      openDetail(item, statusDisplayLabel(item.status), () => refresh(), openPrerequisite, items),
    getDays: () => staleDays,
    setDays: (days) => {
      staleDays = days;
      writeLocal(STALE_DAYS_KEY, String(days));
    },
    setControlsDisabled: setViewControlsDisabled,
    onOpen: () => closePeerViews(),
    captureState: captureBoardViewState,
    applyState: applyBoardViewState,
  });
} catch (error) {
  console.error(
    `[orca-board] stale view unavailable: ${error instanceof Error ? error.message : String(error)}`,
  );
}

await customElements.whenDefined("ui-toggle-group");
filterEl.value = bots.length ? [] : [ALL_BOTS];
setInterval(tick, 1000);
refresh();
