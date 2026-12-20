import { type Item, itemLabel, statusDisplayLabel } from "../board";
import {
  type BoardViewSnapshot,
  type BoardViewState,
  decisionReasonLabel,
  focusFallbackId,
  globalDecisionCount,
  globalDecisions,
  snapshotBoardState,
} from "../decisions";
import { el, renderAvatar, renderCopyButton, setTime } from "./dom";
import { CLOSE_ICON } from "./icons";

type DialogEl = HTMLElement & { open?: boolean };

export interface DecisionsConfig {
  /** The raw loaded items, before any board filtering. */
  getItems: () => Item[];
  /** The board element the view replaces while it is open. */
  boardEl: HTMLElement;
  /** Opens one item's read-only details from the loaded payload. */
  openItem: (item: Item) => void;
  /** The board state worth restoring on close. */
  captureState: () => BoardViewState;
  /** Puts a captured board state back. */
  applyState: (state: BoardViewSnapshot) => void;
  /**
   * Disables or re-enables the header controls that change the bot filter
   * or column settings. While the view is open they stay disabled, so
   * closing can never overwrite settings saved in the meantime.
   */
  setControlsDisabled: (disabled: boolean) => void;
  /**
   * Runs when this view is about to open, before the board state is captured, so the
   * caller can close any other overlay view first. Closing the other view restores
   * the board through the same path, and this view then captures that restored
   * state, so the views can never be open together or orphaned underneath.
   */
  onOpen?: () => void;
}

/**
 * The global decisions view: one count in the header opening every Needs
 * you item and every open item assigned to you, oldest first, across every
 * bot and column, hidden ones included. The board itself is only hidden
 * while the view is open, never rebuilt, so closing puts back exactly the
 * board that was there: filter, column settings, scroll and focus.
 *
 * This module is optional by design: elements are looked up at init, a
 * missing piece returns a no-op handle, and update failures are caught, so
 * nothing here can break the board's own rendering or refresh.
 */
export function initDecisions(config: DecisionsConfig): { update: () => void; close: () => void } {
  const openButtonEl = document.getElementById("decisions-open") as HTMLButtonElement | null;
  const countEl = document.getElementById("decisions-count") as HTMLElement | null;
  const viewEl = document.getElementById("decisions-view") as HTMLElement | null;
  const listEl = document.getElementById("decisions-list") as HTMLElement | null;
  const closeEl = document.getElementById("decisions-close") as HTMLButtonElement | null;
  const detailEl = document.getElementById("detail") as DialogEl | null;
  if (!openButtonEl || !countEl || !viewEl || !listEl || !closeEl) {
    return { update: () => {}, close: () => {} };
  }
  closeEl.innerHTML = CLOSE_ICON;

  let open = false;
  let saved: BoardViewSnapshot | null = null;
  let lastOpenedId: string | null = null;
  let detailOpen = false;

  function rowButton(id: string): HTMLButtonElement | null {
    return (
      listEl?.querySelector<HTMLButtonElement>(
        `button.decision-open[data-id="${CSS.escape(id)}"]`,
      ) ?? null
    );
  }

  function rowIds(): string[] {
    return [...(listEl?.querySelectorAll<HTMLElement>(".decision-row") ?? [])].map(
      (row) => row.dataset.id ?? "",
    );
  }

  function renderRows() {
    const active = document.activeElement as HTMLElement | null;
    const focusedId = active?.closest<HTMLElement>(".decision-row")?.dataset.id ?? null;
    const beforeIds = rowIds();
    // Scroll anchor: the focused row when focus is in the list, else the
    // first row. Keeping its screen position after the replace means a
    // refresh never jumps the rows the user is looking at.
    const anchorId = focusedId ?? beforeIds[0] ?? null;
    const anchorTop = anchorId
      ? listEl
          ?.querySelector<HTMLElement>(`.decision-row[data-id="${CSS.escape(anchorId)}"]`)
          ?.getBoundingClientRect().top
      : undefined;
    const entries = globalDecisions(config.getItems());
    if (!entries.length) {
      listEl?.replaceChildren(
        el("p", { className: "decisions-empty" }, ["Nothing needs you right now."]),
      );
      if (open && focusedId) closeEl?.focus();
      return;
    }
    const rows = entries.map(({ item, reasons }) => {
      const meta = el("div", { className: "decision-meta" }, [
        renderAvatar(item.owner),
        el("span", { className: "owner" }, [item.owner]),
      ]);
      const label = itemLabel(item);
      if (label)
        meta.append(el("span", { className: "item-id" }, [label]), renderCopyButton(label));
      // The reason label already says Needs you, so the status pill only adds the column name otherwise.
      if (item.status !== "needs_you") {
        meta.append(
          el("span", { className: "status-pill", dataset: { status: item.status } }, [
            statusDisplayLabel(item.status),
          ]),
        );
      }
      meta.append(el("span", { className: "decision-reason" }, [decisionReasonLabel(reasons)]));
      const time = document.createElement("time");
      setTime(time, item.changedAt);
      meta.append(time);
      const openButton = el(
        "button",
        {
          type: "button",
          className: "decision-open",
          dataset: { id: item.id },
          ariaHasPopup: "dialog",
        },
        [item.title],
      );
      openButton.addEventListener("click", () => {
        lastOpenedId = item.id;
        config.openItem(item);
      });
      const row = el("article", { className: "decision-row", dataset: { id: item.id } }, [
        el("h3", { className: "decision-title" }, [openButton]),
        meta,
      ]);
      row.addEventListener("click", (event) => {
        const target = event.target as HTMLElement;
        if (
          target.closest(".decision-open, button:not(.decision-open), a, .item-id") ||
          window.getSelection()?.toString()
        )
          return;
        lastOpenedId = item.id;
        config.openItem(item);
      });
      return row;
    });
    listEl?.replaceChildren(...rows);
    // Keep the anchored row in place on screen when a refresh moved rows above it.
    if (open && anchorId && anchorTop !== undefined) {
      const nextTop = listEl
        ?.querySelector<HTMLElement>(`.decision-row[data-id="${CSS.escape(anchorId)}"]`)
        ?.getBoundingClientRect().top;
      if (nextTop !== undefined && nextTop !== anchorTop) {
        window.scrollBy(0, nextTop - anchorTop);
      }
    }
    // Focus: same row when it survives, else the next surviving row, else
    // the row before it, else the close button. Never the bare page.
    if (open && focusedId && document.activeElement === document.body) {
      const target = focusFallbackId(
        beforeIds,
        focusedId,
        entries.map((e) => e.item.id),
      );
      const button = target ? rowButton(target) : null;
      if (button) button.focus();
      else closeEl?.focus();
    }
  }

  function updateCount() {
    const count = globalDecisionCount(config.getItems());
    if (countEl) {
      countEl.textContent = String(count);
      countEl.hidden = count === 0;
    }
    openButtonEl?.setAttribute(
      "aria-label",
      count === 1 ? "Decisions, 1 item needs you" : `Decisions, ${count} items need you`,
    );
    openButtonEl?.classList.toggle("has-decisions", count > 0);
  }

  function openView() {
    if (open || !viewEl) return;
    // Another overlay view may be open: the caller closes it first, which puts
    // the board back, and only then is the state below captured. Capturing
    // first would save the hidden board's scrolled-to-top position instead.
    config.onOpen?.();
    saved = snapshotBoardState(config.captureState());
    open = true;
    config.setControlsDisabled(true);
    config.boardEl.hidden = true;
    viewEl.hidden = false;
    renderRows();
    window.scrollTo(0, 0);
    closeEl?.focus();
  }

  function closeView() {
    if (!open || !viewEl) return;
    open = false;
    viewEl.hidden = true;
    config.boardEl.hidden = false;
    config.setControlsDisabled(false);
    const hadFocus = saved?.focusedCardId ?? null;
    // Focus first, restore scroll last: focusing the header button scrolls
    // it into view, which would undo the restored board position if the
    // scroll restore ran before it. With a card to refocus, applyState
    // focuses it and still ends on the scroll restore.
    if (!hadFocus) openButtonEl?.focus();
    if (saved) config.applyState(saved);
    saved = null;
  }

  openButtonEl?.addEventListener("click", openView);
  closeEl?.addEventListener("click", closeView);
  // Capture phase, and read the dialog's own open state: the details dialog
  // closes on this same Escape before a bubble listener could see it still
  // open, and closing the details must return here, not close the view too.
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && open && !detailOpen && detailEl?.open !== true) closeView();
    },
    true,
  );
  // Closing the details returns here, to the row that opened them, not to the board.
  detailEl?.addEventListener("openchangecomplete", (event) => {
    detailOpen = (event as CustomEvent<{ value: boolean }>).detail.value;
    if (detailOpen || !open) return;
    const id = lastOpenedId;
    if (id && rowButton(id)) rowButton(id)?.focus();
    else closeEl?.focus();
  });

  return {
    /** Refreshes the header count, and the open list when the view is showing. Any failure stays inside this view. */
    update: () => {
      try {
        updateCount();
        if (open) renderRows();
      } catch (error) {
        console.error(
          `[orca-board] decisions update failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
    /** Closes the view and restores the board, for mutual exclusion with peer overlay views. */
    close: closeView,
  };
}
