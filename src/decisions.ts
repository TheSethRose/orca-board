import type { ColumnSettings, Item, Status } from "./board";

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
 * The item is assigned to you and still open. The board model reads an
 * assignee of kind "owner" from the CLI as "You", so that is the marker:
 * an item assigned to another bot never counts here.
 */
export function isYours(item: Pick<Item, "status" | "assignee">): boolean {
  return isOpenStatus(item.status) && item.assignee === "You";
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
 * rule the page merge uses. Ordering is by last change, oldest first, with
 * the item id breaking ties so the order never depends on input order.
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
  entries.sort((a, b) => {
    const byAge = a.item.changedAt - b.item.changedAt;
    return byAge !== 0 ? byAge : a.item.id.localeCompare(b.item.id);
  });
  return entries;
}

/** The single global count: Needs you plus yours, each item once. */
export function globalDecisionCount(items: readonly Item[]): number {
  return globalDecisions(items).length;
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
