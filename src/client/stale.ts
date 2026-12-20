import { type Item, itemLabel, relativeTime, statusDisplayLabel } from "../board";
import {
  type BoardViewSnapshot,
  type BoardViewState,
  focusFallbackId,
  snapshotBoardState,
} from "../decisions";
import { parseStaleDaysInput, type StaleEntry, staleEntries } from "../stale";
import { el, renderAvatar, setTime } from "./dom";
import { CLOSE_ICON } from "./icons";

type DialogEl = HTMLElement & { open?: boolean };

export interface StaleConfig {
  /** The raw loaded items, before any board filtering. */
  getItems: () => readonly Item[];
  /** The board element the view replaces while it is open. */
  boardEl: HTMLElement;
  /** Opens one item's normal details. The list itself never changes anything. */
  openItem: (item: Item) => void;
  /** The board state worth restoring on close. */
  captureState: () => BoardViewState;
  /** Puts a captured board state back. */
  applyState: (state: BoardViewSnapshot) => void;
  /**
   * Disables or re-enables the header controls that change the bot filter
   * or column settings, exactly as the decisions view does, so closing can
   * never overwrite settings saved in the meantime.
   */
  setControlsDisabled: (disabled: boolean) => void;
  /** The chosen cut-off in days: 0 means the stale view is off. */
  getDays: () => number;
  /** Stores a new day count chosen in the view. Persistence is the caller's job. */
  setDays: (days: number) => void;
  /**
   * Runs when this view is about to open, before the board state is captured, so the
   * caller can close any other overlay view first. Closing the other view restores
   * the board through the same path, and this view then captures that restored
   * state, so the two views can never be open together or orphaned underneath.
   */
  onOpen?: () => void;
}

/**
 * The stale view: open work that has stopped moving (see staleEntries in ../stale for
 * the cut-off, the snooze-return rule, and every exclusion), most stale first, across
 * every bot, opening a row shows the item's normal details. The board itself is only
 * hidden while the view is open, never rebuilt, so closing puts back exactly the
 * board that was there: filter, column settings, scroll and focus. Closing an item's
 * details returns here, to the row that opened them.
 *
 * This module is optional by design: elements are looked up at init, a missing piece
 * returns a no-op handle, and update failures are caught, so nothing here can break
 * the board's own rendering or refresh.
 */
export function initStale(config: StaleConfig): { update: () => void; close: () => void } {
  const openButtonEl = document.getElementById("stale-open") as HTMLButtonElement | null;
  const countEl = document.getElementById("stale-count") as HTMLElement | null;
  const viewEl = document.getElementById("stale-view") as HTMLElement | null;
  const listEl = document.getElementById("stale-list") as HTMLElement | null;
  const closeEl = document.getElementById("stale-close") as HTMLButtonElement | null;
  const daysEl = document.getElementById("stale-days") as HTMLInputElement | null;
  const detailEl = document.getElementById("detail") as DialogEl | null;
  if (!openButtonEl || !countEl || !viewEl || !listEl || !closeEl || !daysEl) {
    return { update: () => {}, close: () => {} };
  }
  closeEl.innerHTML = CLOSE_ICON;

  let open = false;
  let saved: BoardViewSnapshot | null = null;
  let lastOpenedId: string | null = null;
  let detailOpen = false;

  function rowButton(id: string): HTMLButtonElement | null {
    const buttons = [...(listEl?.querySelectorAll<HTMLButtonElement>(".stale-open") ?? [])];
    return buttons.find((button) => button.dataset.id === id) ?? null;
  }

  function rowIds(): string[] {
    return [...(listEl?.querySelectorAll<HTMLElement>(".stale-row") ?? [])].map(
      (row) => row.dataset.id ?? "",
    );
  }

  function entriesForView(): StaleEntry[] {
    return staleEntries(config.getItems(), { now: Date.now(), days: config.getDays() });
  }

  function row(entry: StaleEntry): HTMLElement {
    const { item } = entry;
    const now = Date.now();
    const meta = el("div", { className: "stale-meta" }, [
      renderAvatar(item.owner),
      el("span", { className: "owner" }, [item.owner]),
    ]);
    const label = itemLabel(item);
    if (label) meta.append(el("span", { className: "item-id" }, [label]));
    meta.append(
      el("span", { className: "status-pill", dataset: { status: item.status } }, [
        statusDisplayLabel(item.status),
      ]),
    );
    if (entry.lastActivityAt > 0) {
      const activity = document.createElement("time");
      setTime(activity, entry.lastActivityAt);
      meta.append("Last activity ", activity);
    } else {
      // Qualified through a past snooze return alone: say so instead of a time.
      meta.append("Last activity unknown");
    }
    if (entry.snoozeReturnUsed && entry.snoozeReturnAt !== null) {
      meta.append(
        el("span", { className: "stale-return" }, [
          `Snooze returned ${relativeTime(entry.snoozeReturnAt, now)}`,
        ]),
      );
    }
    const openButton = el(
      "button",
      {
        type: "button",
        className: "stale-open",
        dataset: { id: item.id },
        ariaHasPopup: "dialog",
      },
      [item.title],
    );
    openButton.addEventListener("click", () => {
      lastOpenedId = item.id;
      config.openItem(item);
    });
    return el("article", { className: "stale-row", dataset: { id: item.id } }, [
      el("h3", { className: "stale-title" }, [openButton]),
      meta,
    ]);
  }

  function renderRows() {
    const active = document.activeElement as HTMLElement | null;
    const focusedId =
      active && listEl?.contains(active)
        ? (active.closest<HTMLElement>(".stale-row")?.dataset.id ?? null)
        : null;
    const beforeIds = rowIds();
    const entries = entriesForView();
    if (!entries.length) {
      listEl?.replaceChildren(
        el("p", { className: "stale-empty" }, [
          config.getDays() <= 0
            ? "Stale view is off. Set the days to 1 or more to turn it on."
            : "Nothing is stale right now.",
        ]),
      );
      if (open && focusedId) closeEl?.focus();
      return;
    }
    listEl?.replaceChildren(...entries.map(row));
    // Focus: same row when it survives, else the next surviving row, else
    // the row before it, else the close button. Never the bare page.
    if (open && focusedId) {
      const target = focusFallbackId(
        beforeIds,
        focusedId,
        entries.map((entry) => entry.item.id),
      );
      const button = target ? rowButton(target) : null;
      if (button) button.focus();
      else closeEl?.focus();
    }
  }

  function updateCount() {
    const count = entriesForView().length;
    if (countEl) {
      countEl.textContent = String(count);
      countEl.hidden = count === 0;
    }
    openButtonEl?.setAttribute(
      "aria-label",
      count === 1 ? "Stale, 1 item" : `Stale, ${count} items`,
    );
    openButtonEl?.classList.toggle("has-stale", count > 0);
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
    if (daysEl) daysEl.value = String(config.getDays());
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
    // Focus first, restore scroll last, for the same reason the decisions
    // view does: focusing scrolls, and the restored position must win.
    if (!hadFocus) openButtonEl?.focus();
    if (saved) config.applyState(saved);
    saved = null;
  }

  openButtonEl?.addEventListener("click", openView);
  closeEl?.addEventListener("click", closeView);
  // A changed day count persists through the caller and re-renders at once; a
  // value that is not a whole number of days changes nothing and resets the box.
  daysEl?.addEventListener("change", () => {
    const days = parseStaleDaysInput(daysEl.value);
    if (days === null) {
      daysEl.value = String(config.getDays());
      return;
    }
    config.setDays(days);
    daysEl.value = String(days);
    updateCount();
    if (open) renderRows();
  });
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
    const button = id ? rowButton(id) : null;
    if (button) button.focus();
    else closeEl?.focus();
  });

  return {
    /** Closes the view through the same restore path as its close button. No-op when it is not open. */
    close: closeView,
    /** Refreshes the header count, and the open list when the view is showing. Any failure stays inside this view. */
    update: () => {
      try {
        updateCount();
        if (open) renderRows();
      } catch (error) {
        console.error(
          `[orca-board] stale update failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}
