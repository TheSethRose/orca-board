import type { OrphanReport, OrphanWorker } from "../board";
import {
  type BoardViewSnapshot,
  type BoardViewState,
  focusFallbackId,
  snapshotBoardState,
} from "../decisions";
import { el, icon, renderAvatar, setTime } from "./dom";
import { CLOSE_ICON, PR_ICON } from "./icons";

type DialogEl = HTMLElement & { open?: boolean };

export interface OrphansConfig {
  /**
   * The latest orphan report from the board payload, or undefined while no
   * comparison has landed yet. Undefined means not checked yet, never zero
   * orphans: the button and the view say so until a report arrives.
   */
  getReport: () => OrphanReport | undefined;
  /** The board element the view replaces while it is open. */
  boardEl: HTMLElement;
  /** The board state worth restoring on close. */
  captureState: () => BoardViewState;
  /** Puts a captured board state back. */
  applyState: (state: BoardViewSnapshot) => void;
  /**
   * Disables or re-enables the header controls that change the bot filter
   * or column settings, the same discipline the decisions view uses.
   */
  setControlsDisabled: (disabled: boolean) => void;
  /** Closes the other overlay views (decisions, search) before this one opens. */
  closeOtherViews: () => void;
}

const CHECKING_TEXT =
  "Checking for running workers without a card. Results usually appear within a few seconds of the board loading.";
const ALL_CLEAR_TEXT = "No running workers without a card.";
const FOUND_NONE_TEXT = "No workers without a card found so far.";
const CHECKED_TEXT = "Checked";
const PENDING_TEXT = "Checking again for newer results.";

/**
 * The workers-without-a-card view: every running worker no card links to,
 * from the board payload's orphan report. Rows are read-only (a worker with
 * no card has nothing to open here; its pull request link, when it carries
 * one, is the only link out). The board itself is only hidden while the
 * view is open, never rebuilt, so closing puts back exactly the board that
 * was there: filter, column settings, scroll and focus.
 *
 * Coverage states, exactly as the payload carries them: no report yet
 * reads as checking, never as zero. An incomplete report lists the workers
 * found so far under a banner and never an all-clear or a total. Only a
 * complete report with no orphans reads as the all-clear.
 *
 * This module is optional by design, like decisions: elements are looked
 * up at init, a missing piece returns a no-op handle, and update failures
 * are caught, so nothing here can break the board's own rendering.
 */
export function initOrphans(config: OrphansConfig): {
  update: () => void;
  close: () => void;
  isOpen: () => boolean;
} {
  const openButtonEl = document.getElementById("orphans-open") as HTMLButtonElement | null;
  const countEl = document.getElementById("orphans-count") as HTMLElement | null;
  const viewEl = document.getElementById("orphans-view") as HTMLElement | null;
  const listEl = document.getElementById("orphans-list") as HTMLElement | null;
  const closeEl = document.getElementById("orphans-close") as HTMLButtonElement | null;
  const detailEl = document.getElementById("detail") as DialogEl | null;
  if (!openButtonEl || !countEl || !viewEl || !listEl || !closeEl) {
    return { update: () => {}, close: () => {}, isOpen: () => false };
  }
  closeEl.innerHTML = CLOSE_ICON;

  let open = false;
  let saved: BoardViewSnapshot | null = null;
  let detailOpen = false;

  function rowIds(): string[] {
    return [...(listEl?.querySelectorAll<HTMLElement>(".orphan-row") ?? [])].map(
      (row) => row.dataset.id ?? "",
    );
  }

  function rowEl(id: string): HTMLElement | null {
    return (
      [...(listEl?.querySelectorAll<HTMLElement>(".orphan-row") ?? [])].find(
        (row) => row.dataset.id === id,
      ) ?? null
    );
  }

  function orphanRow(orphan: OrphanWorker): HTMLElement {
    const titleText = orphan.title ?? "No title given";
    const titleProps: { title?: string } = {};
    if (orphan.title) titleProps.title = orphan.title;
    const metaParts: (Node | string)[] = [
      renderAvatar(orphan.bot),
      el("span", { className: "owner", title: orphan.bot }, [orphan.bot]),
    ];
    if (orphan.agent)
      metaParts.push(
        el("span", { className: "orphan-agent", title: orphan.agent }, [orphan.agent]),
      );
    if (orphan.state) metaParts.push(el("span", { className: "orphan-state" }, [orphan.state]));
    if (orphan.pr) {
      metaParts.push(
        el(
          "a",
          {
            className: "pr orphan-pr",
            href: orphan.pr.url,
            target: "_blank",
            rel: "noopener noreferrer",
          },
          [
            icon(PR_ICON, "pr-icon", "sm"),
            orphan.pr.number ? `PR #${orphan.pr.number}` : "Pull request",
            el("span", { className: "sr-only" }, [" (opens in a new tab)"]),
          ],
        ),
      );
    }
    const started = document.createElement("time");
    setTime(started, orphan.startedAt);
    metaParts.push("Started ", started);

    const parts: (Node | string)[] = [
      el("h3", { className: "orphan-title", ...titleProps }, [titleText]),
      el("div", { className: "orphan-meta" }, metaParts),
    ];
    const tags: HTMLElement[] = [];
    const tag = (label: string, value: string | null) => {
      if (value === null) return;
      const text = `${label}: ${value}`;
      tags.push(el("span", { className: "orphan-tag", title: text }, [text]));
    };
    tag("Source", orphan.source);
    tag("Workspace", orphan.workspace);
    tag("Server", orphan.server);
    if (tags.length) parts.push(el("div", { className: "orphan-tags" }, tags));
    return el("article", { className: "orphan-row", dataset: { id: orphan.dispatchId } }, parts);
  }

  function incompleteBanner(report: OrphanReport): string {
    const bots = report.incompleteBots.length ? report.incompleteBots.join(", ") : "one bot";
    return `Checking did not finish for ${bots}. The workers found so far are listed below. More may appear after the next refresh.`;
  }

  function renderRows() {
    const active = document.activeElement as HTMLElement | null;
    const focusedId =
      active && listEl?.contains(active)
        ? (active.closest<HTMLElement>(".orphan-row")?.dataset.id ?? null)
        : null;
    const beforeIds = rowIds();
    const report = config.getReport();
    if (!report) {
      listEl?.replaceChildren(el("p", { className: "orphans-checking" }, [CHECKING_TEXT]));
      if (open && focusedId) closeEl?.focus();
      return;
    }
    const rows = report.orphans.map(orphanRow);
    const parts: HTMLElement[] = [];
    // The report's own age, never silently current: when the server stamps when
    // the comparison finished, the view shows that time beside the board, and a
    // pending newer check says so instead of letting the last result pass for
    // the newest cards.
    if (report.comparedAt !== undefined || report.pending === true) {
      const checkedParts: (Node | string)[] = [];
      if (report.comparedAt !== undefined) {
        const checkedAt = document.createElement("time");
        setTime(checkedAt, report.comparedAt);
        checkedParts.push(`${CHECKED_TEXT} `, checkedAt);
      }
      if (report.pending === true) {
        if (checkedParts.length) checkedParts.push(" · ");
        checkedParts.push(PENDING_TEXT);
      }
      parts.push(el("p", { className: "orphans-checked" }, checkedParts));
    }
    if (!report.complete) {
      parts.push(
        el("p", { className: "orphans-banner", role: "status" }, [incompleteBanner(report)]),
      );
      if (!rows.length) parts.push(el("p", { className: "orphans-found-none" }, [FOUND_NONE_TEXT]));
    } else if (!rows.length) {
      parts.push(el("p", { className: "orphans-empty" }, [ALL_CLEAR_TEXT]));
    }
    listEl?.replaceChildren(...parts, ...rows);
    // Focus: the same row when it survives (its pull request link), else
    // the next surviving row, else the close button. Never the bare page.
    if (
      open &&
      focusedId &&
      (!document.activeElement || document.activeElement === document.body)
    ) {
      const target = focusFallbackId(
        beforeIds,
        focusedId,
        report.orphans.map((orphan) => orphan.dispatchId),
      );
      const row = target ? rowEl(target) : null;
      const link = row?.querySelector<HTMLAnchorElement>(".orphan-pr") ?? null;
      if (link) link.focus();
      else closeEl?.focus();
    }
  }

  function updateCount() {
    const report = config.getReport();
    if (!report) {
      if (countEl) {
        countEl.textContent = "…";
        countEl.hidden = false;
      }
      openButtonEl?.setAttribute("aria-label", "Workers without a card, checking; not yet known");
      openButtonEl?.classList.remove("has-orphans");
      return;
    }
    if (!report.complete) {
      // No total conclusion: the count is only what was found so far, and the
      // badge says so visibly with the same ellipsis the checking state uses,
      // so it never reads as a complete total.
      const found = report.orphans.length;
      if (countEl) {
        countEl.textContent = found ? `${found}…` : "…";
        countEl.hidden = false;
      }
      openButtonEl?.setAttribute(
        "aria-label",
        found
          ? `Workers without a card, ${found} found so far; checking did not finish`
          : "Workers without a card, checking did not finish; none found so far",
      );
      openButtonEl?.classList.toggle("has-orphans", found > 0);
      return;
    }
    const total = report.total ?? report.orphans.length;
    if (countEl) {
      countEl.textContent = String(total);
      // A known zero hides the badge; checking states above stay visible.
      countEl.hidden = total === 0;
    }
    openButtonEl?.setAttribute(
      "aria-label",
      total === 0 ? "Workers without a card, none" : `Workers without a card, ${total}`,
    );
    openButtonEl?.classList.toggle("has-orphans", total > 0);
  }

  function openView() {
    if (open || !viewEl) return;
    config.closeOtherViews();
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
    // Focus first, restore scroll last, same order as the decisions view:
    // focusing the header button scrolls it into view, which would undo
    // the restored board position if the scroll restore ran before it.
    if (!hadFocus) openButtonEl?.focus();
    if (saved) config.applyState(saved);
    saved = null;
  }

  openButtonEl?.addEventListener("click", openView);
  closeEl?.addEventListener("click", closeView);
  // Capture phase, and read the dialog's own open state, like decisions:
  // the details dialog closes on this same Escape before a bubble listener
  // could see it still open, and closing the details must return here.
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && open && !detailOpen && detailEl?.open !== true) closeView();
    },
    true,
  );
  detailEl?.addEventListener("openchangecomplete", (event) => {
    detailOpen = (event as CustomEvent<{ value: boolean }>).detail.value;
    if (detailOpen || !open) return;
    closeEl?.focus();
  });

  return {
    /** Refreshes the header count, and the open list when the view is showing. Any failure stays inside this view. */
    update: () => {
      try {
        updateCount();
        if (open) renderRows();
      } catch (error) {
        console.error(
          `[orca-board] orphans update failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
    close: closeView,
    isOpen: () => open,
  };
}
