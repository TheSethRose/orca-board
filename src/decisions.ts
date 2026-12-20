import {
  type ColumnSettings,
  type Item,
  resolveDependencyChain,
  type Status,
  statusDisplayLabel,
} from "./board";
import type { ItemDetail } from "./detail";

/** Why an item is in the global decisions list: the bot is waiting on you, or the item is yours. */
export type DecisionReason = "needs_you" | "yours";

export interface DecisionEntry {
  item: Item;
  reasons: DecisionReason[];
}

const OPEN_STATUSES: readonly Status[] = ["needs_you", "in_progress", "waiting", "planned"];

/** Open means not closed: the four columns a decision can still sit in. */
export function isOpenStatus(status: Status): boolean {
  return OPEN_STATUSES.includes(status);
}

/** The item is in Needs you, so the owning bot is waiting on you. */
export function isNeedsYou(item: Pick<Item, "status">): boolean {
  return item.status === "needs_you";
}

/**
 * The item is assigned to you and still open. Only the assignee kind says
 * this: a bot whose name reads "You" is still a bot assignment and never
 * counts here, whatever its display name is.
 */
export function isYours(item: Pick<Item, "status" | "assigneeKind">): boolean {
  return isOpenStatus(item.status) && item.assigneeKind === "owner";
}

/** The reasons an item belongs in the global list, in display order. Empty when it does not. */
export function decisionReasons(item: Item): DecisionReason[] {
  const reasons: DecisionReason[] = [];
  if (isNeedsYou(item)) reasons.push("needs_you");
  if (isYours(item)) reasons.push("yours");
  return reasons;
}

/** Plain label for one entry's reasons, like "Needs you · Yours". */
export function decisionReasonLabel(reasons: readonly DecisionReason[]): string {
  return reasons.map((reason) => (reason === "needs_you" ? "Needs you" : "Yours")).join(" · ");
}

/**
 * Every decision across every bot and column, oldest first.
 *
 * Takes the raw loaded list, before bot filtering, hidden bots, hidden
 * columns, or the Done window take anything out, so an item stays listed
 * wherever the board hides it. Each item appears once even when it is both
 * in Needs you and yours, and a repeated id keeps its first copy, the same
 * rule the page merge uses. Ordering is by creation time, oldest first, so
 * new activity on an old item never pushes it down the list; an item with
 * no usable creation time falls back to its last change. The item id
 * breaks ties so the order never depends on input order.
 */
export function globalDecisions(items: readonly Item[]): DecisionEntry[] {
  const seen = new Set<string>();
  const entries: DecisionEntry[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const reasons = decisionReasons(item);
    if (reasons.length) entries.push({ item, reasons });
  }
  const createdOrder = (item: Item) => (item.createdAt > 0 ? item.createdAt : item.changedAt);
  entries.sort((a, b) => {
    const byAge = createdOrder(a.item) - createdOrder(b.item);
    return byAge !== 0 ? byAge : a.item.id.localeCompare(b.item.id);
  });
  return entries;
}

/** The single global count: Needs you plus yours, each item once. */
export function globalDecisionCount(items: readonly Item[]): number {
  return globalDecisions(items).length;
}

/**
 * Where focus goes when a refresh replaces the list rows. The focused row
 * itself when it survives; otherwise the next row after it in the old order
 * that survives, then the last surviving row before it. Null when no row
 * survives, so the caller can fall back to the close button instead of
 * dropping focus to the page.
 */
export function focusFallbackId(
  beforeIds: readonly string[],
  focusedId: string,
  survivingIds: readonly string[],
): string | null {
  if (!beforeIds.length || !survivingIds.length) return null;
  if (survivingIds.includes(focusedId)) return focusedId;
  const surviving = new Set(survivingIds);
  const at = beforeIds.indexOf(focusedId);
  if (at < 0) return survivingIds[0] ?? null;
  for (let i = at + 1; i < beforeIds.length; i++) {
    const id = beforeIds[i] as string;
    if (surviving.has(id)) return id;
  }
  for (let i = at - 1; i >= 0; i--) {
    const id = beforeIds[i] as string;
    if (surviving.has(id)) return id;
  }
  return null;
}

/**
 * The read-only details payload for one item, built only from what the
 * board list already loaded. Opening a decision row through this makes no
 * extra read and carries no answer or attach path: no pending question, no
 * version to write against, and no history beyond what the list carried.
 * The dependency chain still resolves against the full loaded list.
 */
export function readOnlyDetail(
  item: Item,
  allItems: readonly Item[],
  now: number = Date.now(),
): ItemDetail {
  return {
    id: item.id,
    title: item.title,
    status: item.status,
    statusLabel: statusDisplayLabel(item.status),
    number: item.number,
    owner: item.owner,
    assignee: item.assigneeKind === "owner" ? "You" : item.assignee,
    changedAt: item.changedAt,
    doneMeans: item.doneMeans,
    description: item.description,
    dependencies: resolveDependencyChain(
      {
        id: item.id,
        owner: item.owner,
        number: item.number,
        title: item.title,
        status: item.status,
        description: item.description,
        snoozedUntil: item.snoozedUntil,
      },
      allItems,
      now,
    ),
    questions: [],
    wait: item.wait,
    workers: item.workers,
    version: null,
    prs: item.pr
      ? [{ number: item.pr.number, url: item.pr.url, state: item.pr.state ?? null, title: null }]
      : [],
    links: [],
    history: [],
  };
}

/**
 * The board state the global view must put back when it closes: the bot
 * filter, the column settings (order, hidden columns, hidden bots), the
 * board and page scroll, and the card that had focus. Opening the view
 * changes none of this, so closing only has to re-show the board and put
 * the scroll and focus back where they were.
 */
export interface BoardViewSnapshot {
  bots: string[];
  columnSettings: ColumnSettings;
  boardScrollLeft: number;
  boardScrollTop: number;
  windowScrollY: number;
  focusedCardId: string | null;
}

export interface BoardViewState {
  bots: readonly string[];
  columnSettings: ColumnSettings;
  boardScrollLeft: number;
  boardScrollTop: number;
  windowScrollY: number;
  focusedCardId: string | null;
}

/** A copy of the board state worth restoring, deep enough that later edits cannot reach it. */
export function snapshotBoardState(state: BoardViewState): BoardViewSnapshot {
  return {
    bots: [...state.bots],
    columnSettings: {
      order: [...state.columnSettings.order],
      hidden: [...state.columnSettings.hidden],
      hiddenBots: [...state.columnSettings.hiddenBots],
      ...(state.columnSettings.plannedBlockedOpen === true ? { plannedBlockedOpen: true } : {}),
    },
    boardScrollLeft: state.boardScrollLeft,
    boardScrollTop: state.boardScrollTop,
    windowScrollY: state.windowScrollY,
    focusedCardId: state.focusedCardId,
  };
}

/**
 * The board state to apply again on close: the snapshot's values in fresh
 * copies, so applying them never aliases the snapshot itself.
 */
export function restoredBoardState(snapshot: BoardViewSnapshot): BoardViewSnapshot {
  return snapshotBoardState(snapshot);
}

/** The three moves of a close restore, in the order they must run. */
export interface BoardPositionRestore {
  /** Puts focus back on the saved card, when there is one. Focusing may scroll the board. */
  focusCard: () => void;
  /** Sets the board's own horizontal and vertical scroll. */
  scrollBoard: (left: number, top: number) => void;
  /** Sets the page scroll. */
  scrollWindow: (y: number) => void;
}

/**
 * Focus first, scroll last, on every axis. Focusing a card scrolls the
 * board to bring it into view, horizontally as well as vertically, so any
 * scroll set before the focus lands gets undone by it. Running the focus
 * first and both board scrolls after it leaves the saved position as the
 * final word, with the page scroll after those.
 */
export function restoreBoardPosition(
  state: Pick<BoardViewSnapshot, "boardScrollLeft" | "boardScrollTop" | "windowScrollY">,
  restore: BoardPositionRestore,
): void {
  restore.focusCard();
  restore.scrollBoard(state.boardScrollLeft, state.boardScrollTop);
  restore.scrollWindow(state.windowScrollY);
}
