import { type Item, itemLabel, statusDisplayLabel } from "../board";
import {
  closeSummary,
  SEARCH_EMPTY_HINT,
  SEARCH_INCOMPLETE_NUMBER,
  SEARCH_NO_MATCH,
  searchItems,
} from "../search";
import { el, renderAvatar, setTime } from "./dom";

type DialogEl = HTMLElement & { open?: boolean };

export interface SearchConfig {
  /** The raw loaded items, before any board filtering hides finished work. */
  getItems: () => readonly Item[];
  /** Opens one item's normal details. Search itself never changes board state. */
  openItem: (item: Item) => void;
  /**
   * Called as the panel opens, before it shows, so the board wiring can close
   * a peer overlay view first (decisions, workers) through its restore. The
   * panel then takes focus back for the query being typed.
   */
  onOpen?: () => void;
}

/**
 * The header search: typing searches every loaded item, finished ones
 * included, and each result row opens the normal details for that item. The
 * panel only reads the loaded list and the search box, so opening and closing
 * a result leaves the board behind it — bot filter, column settings, Done
 * clear state, and the 24-hour window — exactly as it was. This module is
 * optional by design: missing elements give a no-op handle, like the
 * decisions view.
 */
export function initSearch(config: SearchConfig): {
  update: () => void;
  close: () => void;
} {
  const input = document.getElementById("board-search") as HTMLInputElement | null;
  const panel = document.getElementById("search-panel") as HTMLElement | null;
  const state = document.getElementById("search-state") as HTMLElement | null;
  const list = document.getElementById("search-list") as HTMLElement | null;
  const detailEl = document.getElementById("detail") as DialogEl | null;
  if (!input || !panel || !state || !list) {
    return { update: () => {}, close: () => {} };
  }
  const searchInput = input as HTMLInputElement;
  const searchPanel = panel as HTMLElement;
  const searchState = state as HTMLElement;
  const searchList = list as HTMLElement;

  let lastOpenedId: string | null = null;
  let detailOpen = false;
  /**
   * One-shot guard for programmatic focus returns: closing the panel puts
   * focus back in the input, and that focus event must not reopen the panel
   * the user just closed (Escape). The guard is consumed by the focus event
   * the call itself fires synchronously, and cleared right after either way,
   * so a genuine later focus into the box still opens the panel.
   */
  let suppressFocusOpen = false;

  function focusInput() {
    suppressFocusOpen = true;
    searchInput.focus({ preventScroll: true });
    suppressFocusOpen = false;
  }

  const isOpen = () => !searchPanel.hidden;

  function rowButton(id: string): HTMLButtonElement | null {
    return (
      [...(searchList.querySelectorAll<HTMLButtonElement>(".search-open") ?? [])].find(
        (button) => button.dataset.id === id,
      ) ?? null
    );
  }

  function showPanel() {
    config.onOpen?.();
    searchPanel.hidden = false;
    // A peer close may restore focus to a board card; the query being typed
    // keeps the input, without scrolling for it.
    if (document.activeElement !== searchInput) searchInput.focus({ preventScroll: true });
    render();
  }

  function closePanel(returnFocus: boolean) {
    if (searchPanel.hidden) return;
    searchPanel.hidden = true;
    if (returnFocus) focusInput();
  }

  function render() {
    const active = document.activeElement as HTMLElement | null;
    const focusedId =
      active && searchList.contains(active)
        ? (active.closest<HTMLElement>(".search-row")?.dataset.id ?? null)
        : null;
    const query = searchInput.value;
    const matches = searchItems(config.getItems(), query);
    if (!query.trim()) {
      searchState.hidden = false;
      searchState.textContent = SEARCH_EMPTY_HINT;
      searchList.replaceChildren();
      return;
    }
    if (query.trim() === "#") {
      searchState.hidden = false;
      searchState.textContent = SEARCH_INCOMPLETE_NUMBER;
      searchList.replaceChildren();
      return;
    }
    if (!matches.length) {
      searchState.hidden = false;
      searchState.textContent = SEARCH_NO_MATCH;
      searchList.replaceChildren();
      return;
    }
    searchState.hidden = true;
    searchState.textContent = "";
    searchList.replaceChildren(...matches.map(row));
    if (focusedId) {
      const button = rowButton(focusedId);
      if (button) button.focus({ preventScroll: true });
      else searchInput.focus({ preventScroll: true });
    }
  }

  function row(item: Item): HTMLElement {
    const meta = el("div", { className: "search-meta" }, [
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
    if (item.pr) {
      meta.append(
        el("span", { className: "search-pr" }, [
          item.pr.number ? `PR #${item.pr.number}` : "Pull request",
        ]),
      );
    }
    const time = document.createElement("time");
    setTime(time, item.changedAt);
    // Every activity time is labeled as such, on open and finished rows alike:
    // a bare relative time beside a Closed line would read as a second close time.
    meta.append("Last activity ", time);
    const openButton = el(
      "button",
      {
        type: "button",
        className: "search-open",
        dataset: { id: item.id },
        ariaHasPopup: "dialog",
      },
      [item.title],
    );
    openButton.addEventListener("click", () => {
      lastOpenedId = item.id;
      config.openItem(item);
    });
    const parts: (Node | string)[] = [el("h3", { className: "search-title" }, [openButton]), meta];
    const closed = closeSummary(item);
    if (closed) parts.push(el("p", { className: "search-closed" }, [closed]));
    return el("article", { className: "search-row", dataset: { id: item.id } }, parts);
  }

  searchInput.addEventListener("input", showPanel);
  searchInput.addEventListener("focus", () => {
    if (suppressFocusOpen) {
      suppressFocusOpen = false;
      return;
    }
    if (!isOpen()) showPanel();
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !isOpen() || detailOpen || detailEl?.open === true) return;
      event.preventDefault();
      closePanel(true);
    },
    true,
  );
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!isOpen()) return;
      const target = event.target as Node;
      if (searchPanel.contains(target) || searchInput.contains(target)) return;
      // A press inside the open details belongs to the details, not to the
      // panel: the panel stays open while its result is being read there.
      if (detailOpen || detailEl?.open === true) return;
      if (detailEl?.contains(target) === true) return;
      closePanel(false);
    },
    true,
  );
  // Closing the details returns here, to the row that opened them, never to a
  // board card that may not exist for finished work. The focus restore never
  // scrolls: the board behind the panel stays where it was.
  detailEl?.addEventListener("openchangecomplete", (event) => {
    detailOpen = (event as CustomEvent<{ value: boolean }>).detail.value;
    if (detailOpen || !isOpen()) return;
    const id = lastOpenedId;
    const button = id ? rowButton(id) : null;
    if (button) button.focus({ preventScroll: true });
    else focusInput();
  });

  return {
    /** Re-renders the results from the loaded items while the panel is showing. */
    update: () => {
      if (isOpen()) render();
    },
    /** Hides the panel without moving focus, for mutual exclusion with peer overlay views. */
    close: () => closePanel(false),
  };
}
