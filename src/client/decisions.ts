import { type Item, itemLabel, statusDisplayLabel } from "../board";
import {
  type BoardViewSnapshot,
  type BoardViewState,
  decisionReasonLabel,
  globalDecisionCount,
  globalDecisions,
  snapshotBoardState,
} from "../decisions";
import { el, renderAvatar, renderCopyButton, setTime } from "./dom";
import { CLOSE_ICON } from "./icons";

const openButtonEl = document.getElementById("decisions-open") as HTMLButtonElement;
const countEl = document.getElementById("decisions-count") as HTMLElement;
const viewEl = document.getElementById("decisions-view") as HTMLElement;
const listEl = document.getElementById("decisions-list") as HTMLElement;
const closeEl = document.getElementById("decisions-close") as HTMLButtonElement;
const detailEl = document.getElementById("detail") as (HTMLElement & { open?: boolean }) | null;
closeEl.innerHTML = CLOSE_ICON;

export interface DecisionsConfig {
  /** The raw loaded items, before any board filtering. */
  getItems: () => Item[];
  /** The board element the view replaces while it is open. */
  boardEl: HTMLElement;
  /** Opens one item's normal details. */
  openItem: (item: Item) => void;
  /** The board state worth restoring on close. */
  captureState: () => BoardViewState;
  /** Puts a captured board state back. */
  applyState: (state: BoardViewSnapshot) => void;
}

/**
 * The global decisions view: one count in the header opening every Needs
 * you item and every open item assigned to you, oldest first, across every
 * bot and column, hidden ones included. The board itself is only hidden
 * while the view is open, never rebuilt, so closing puts back exactly the
 * board that was there: filter, column settings, scroll and focus.
 */
export function initDecisions(config: DecisionsConfig): { update: () => void } {
  let open = false;
  let saved: BoardViewSnapshot | null = null;
  let lastOpenedId: string | null = null;
  let detailOpen = false;

  function rowButton(id: string): HTMLButtonElement | null {
    return listEl.querySelector<HTMLButtonElement>(
      `button.decision-open[data-id="${CSS.escape(id)}"]`,
    );
  }

  function renderRows() {
    const active = document.activeElement as HTMLElement | null;
    const focusedId = active?.closest<HTMLElement>(".decision-row")?.dataset.id ?? null;
    const entries = globalDecisions(config.getItems());
    if (!entries.length) {
      listEl.replaceChildren(
        el("p", { className: "decisions-empty" }, ["Nothing needs you right now."]),
      );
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
    listEl.replaceChildren(...rows);
    // A refresh replaced the rows: put focus back on the same row's button.
    if (open && focusedId && document.activeElement === document.body) {
      rowButton(focusedId)?.focus();
    }
  }

  function updateCount() {
    const count = globalDecisionCount(config.getItems());
    countEl.textContent = String(count);
    openButtonEl.setAttribute(
      "aria-label",
      count === 1 ? "Decisions, 1 item needs you" : `Decisions, ${count} items need you`,
    );
    openButtonEl.classList.toggle("has-decisions", count > 0);
  }

  function openView() {
    if (open) return;
    saved = snapshotBoardState(config.captureState());
    open = true;
    config.boardEl.hidden = true;
    viewEl.hidden = false;
    renderRows();
    window.scrollTo(0, 0);
    closeEl.focus();
  }

  function closeView() {
    if (!open) return;
    open = false;
    viewEl.hidden = true;
    config.boardEl.hidden = false;
    const hadFocus = saved?.focusedCardId ?? null;
    if (saved) config.applyState(saved);
    saved = null;
    // applyState puts focus back on the card that had it; with none, the count button takes it.
    if (!hadFocus) openButtonEl.focus();
  }

  openButtonEl.addEventListener("click", openView);
  closeEl.addEventListener("click", closeView);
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
    else closeEl.focus();
  });

  return {
    /** Refreshes the header count, and the open list when the view is showing. */
    update: () => {
      updateCount();
      if (open) renderRows();
    },
  };
}
