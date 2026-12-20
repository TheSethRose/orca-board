type DialogEl = HTMLElement & { open?: boolean };

export interface SearchConfig {
  /**
   * Runs on every keystroke (the input event, with no debounce) and whenever
   * the query is cleared, so the caller can re-render the board with the new
   * filter applied in place.
   */
  onQueryChange: () => void;
  /**
   * Runs when the search box takes focus or gains typed text, before anything
   * else, so the caller can close any other overlay view first through its
   * own restore path. The overlay views (Stale, Decisions, Snoozed, workers
   * without a card) stay mutually exclusive with each other; the search box
   * itself is not an overlay, it only filters the board behind them.
   */
  onOpen?: () => void;
}

/**
 * The header search box: typing filters the visible board cards in place,
 * across every column, through the caller's re-render. There is no results
 * pop-up; a card that does not match is simply not drawn while the query
 * stands, and a matching card stays in its own column. Clearing the box
 * (deleting the text, the browser's own search clear, or Escape pressed in
 * the box) restores exactly the cards the other board filters show. This
 * module is optional by design: a missing input gives a no-op handle, like
 * the decisions view.
 *
 * Focus and caret: a re-render never touches the input, so typing keeps
 * focus and selection where they are. The one place focus can move is a
 * peer view closing through its restore path (it puts focus on its own
 * button or saved card): activation re-focuses the box and restores the
 * selection in the same interaction, so the first click into the box from
 * an open peer view still lands the caret here.
 */
export function initSearch(config: SearchConfig): {
  getQuery: () => string;
  clear: () => void;
  close: () => void;
} {
  const input = document.getElementById("board-search") as HTMLInputElement | null;
  const detailEl = document.getElementById("detail") as DialogEl | null;
  if (!input) {
    return { getQuery: () => "", clear: () => {}, close: () => {} };
  }
  const searchInput = input as HTMLInputElement;

  let detailOpen = false;
  let activating = false;

  /**
   * Closes any peer overlay view, then keeps focus and selection in the box:
   * the peer close restores focus to its own header button or saved card,
   * which lands after the click that focused this box and would steal the
   * caret (and the first typed letters) from the search. Re-entrant focus
   * events from that re-focus are ignored while activation runs.
   */
  function activate() {
    if (activating) return;
    activating = true;
    try {
      const start = searchInput.selectionStart;
      const end = searchInput.selectionEnd;
      config.onOpen?.();
      if (document.activeElement !== searchInput) {
        searchInput.focus({ preventScroll: true });
      }
      if (start !== null && start !== undefined && end !== null && end !== undefined) {
        try {
          searchInput.setSelectionRange(start, end);
        } catch {
          // Some input types reject selection ranges; focus is already back.
        }
      }
    } finally {
      activating = false;
    }
  }

  function clearQuery() {
    if (!searchInput.value) return;
    searchInput.value = "";
    config.onQueryChange();
  }

  searchInput.addEventListener("input", () => {
    activate();
    config.onQueryChange();
  });
  searchInput.addEventListener("focus", () => {
    if (!activating) activate();
  });

  // Escape pressed in the box clears the query and restores every card the
  // other filters show, keeping focus (and the caret) in the box. Escape
  // anywhere else, an already empty box, and Escape while the details are
  // open all keep their existing meaning: this handler does nothing.
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || detailOpen || detailEl?.open === true) return;
      if (document.activeElement !== searchInput) return;
      if (!searchInput.value) return;
      event.preventDefault();
      clearQuery();
      searchInput.focus({ preventScroll: true });
    },
    true,
  );

  detailEl?.addEventListener("openchangecomplete", (event) => {
    detailOpen = (event as CustomEvent<{ value: boolean }>).detail.value;
  });

  return {
    /** The text currently in the search box, read live on every board render. */
    getQuery: () => searchInput.value,
    /** Empties the box and re-renders, restoring what the other filters show. */
    clear: clearQuery,
    /**
     * Peer overlay views close the search through the shared hook when they
     * open. Closing is a no-op here by design: the box holds no panel to
     * hide, and the query stays in the box so the board underneath still
     * comes back filtered when the peer view closes.
     */
    close: () => {},
  };
}
