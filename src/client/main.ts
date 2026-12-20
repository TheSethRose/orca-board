import "@ui-sdk/web/avatar";
import "@ui-sdk/web/collapsible";
import "@ui-sdk/web/dialog";
import "@ui-sdk/web/toggle";
import {
  buildBoard,
  COLUMNS,
  type ColumnKey,
  captureDoneClear,
  cardNumberLabel,
  type DoneClearState,
  type Item,
  type ItemsResponse,
  itemLabel,
  parseDoneClear,
} from "../board";
import { ALL_BOTS, chipsToBots, initialBots, withBotParam } from "../filter";
import { type Control, type FocusSpot, focusTarget } from "../focus";
import { nextPollDelay, timeLabel, validTime } from "../timing";
import { answerFeedback, renderAnswerControls } from "./answer";
import { openDetail } from "./detail";
import { el, icon, renderAvatar, renderCopyButton, setTime } from "./dom";
import { ARROW_ICON, PR_ICON, STATUS_ICONS } from "./icons";
import { initNewCard } from "./new-card";

const POLL_MS = 12_000;
const BOTS_KEY = "orca-board:bots";
const DONE_COLLAPSED_KEY = "orca-board:done-collapsed";
const DONE_CLEARED_KEY = "orca-board:done-cleared";

const boardEl = document.getElementById("board") as HTMLElement;
const alertEl = document.getElementById("alert") as HTMLElement;
const noticeEl = document.getElementById("notice") as HTMLElement;
const savedNoticeEl = document.getElementById("saved-notice") as HTMLElement;
const updatedEl = document.getElementById("updated") as HTMLElement;
const filterEl = document.getElementById("bot-filter") as HTMLElement & { value: string[] };

let items: Item[] = [];
let loadedAt: number | null = null;
let failedAt: number | null = null;
let bots = initialBots(location.search, readLocal(BOTS_KEY));
/** The bots the chips show as chosen: `bots` minus names no item has. Empty means All. */
let shownBots = bots;

/** The stored Clear state, or null when Done was never cleared (or storage is invalid). */
let doneClear: DoneClearState | null = parseDoneClear(readLocal(DONE_CLEARED_KEY), Date.now());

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
const signature = (item: Item) =>
  JSON.stringify([
    item.title,
    item.status,
    item.owner,
    item.number,
    item.assignee,
    item.pr,
    item.question,
    // Answer feedback survives redraws, so it is part of what the card shows.
    answerFeedback(item.id),
  ]);

function renderCard(item: Item): HTMLElement {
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
      icon(ARROW_ICON, "assign-arrow"),
      el("span", { className: "assignee" }, [
        el("span", { className: "sr-only" }, ["assigned to "]),
        item.assignee,
      ]),
    );
  }
  const time = document.createElement("time");
  setTime(time, item.changedAt);
  meta.append(time);

  const card = el(
    "article",
    { className: "card", dataset: { id: item.id, sig: signature(item) } },
    [
      el("h3", { className: "card-title" }, [
        el("button", { type: "button", className: "card-open", ariaHasPopup: "dialog" }, [
          item.title,
        ]),
      ]),
      meta,
    ],
  );
  if (answerFeedback(item.id) || (item.status === "needs_you" && item.question)) {
    card.append(
      renderAnswerControls({
        itemId: item.id,
        question: item.status === "needs_you" ? item.question : null,
        onSent: () => refresh(),
        onUncertain: () => refresh(),
      }),
    );
  }
  if (item.pr) {
    card.append(
      el("div", { className: "card-foot" }, [
        el(
          "a",
          { className: "pr", href: item.pr.url, target: "_blank", rel: "noopener noreferrer" },
          [
            icon(PR_ICON, "pr-icon"),
            item.pr.number ? `PR #${item.pr.number}` : "Pull request",
            el("span", { className: "sr-only" }, [" (opens in a new tab)"]),
          ],
        ),
      ]),
    );
  }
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

/** Builds a column. Done gets a heading button that collapses its cards, and a Clear button. */
function renderSection(key: ColumnKey, title: string): HTMLElement {
  const empty = el("div", { className: "empty" }, [
    icon(STATUS_ICONS[key], "empty-icon"),
    key === "needs_you" ? "All clear" : "None",
  ]);
  const headParts = [
    icon(STATUS_ICONS[key], "status-icon"),
    el("span", { className: "column-title" }, [title]),
    el("span", { className: "count" }, [
      el("span", { className: "count-value" }),
      el("span", { className: "sr-only" }, [" items"]),
    ]),
  ];
  const cards = el("div", { className: "cards" });
  if (key !== "done") {
    return el("section", { className: "column", dataset: { key } }, [
      el("h2", { className: "column-head", tabIndex: -1 }, headParts),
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
      el("ui-collapsible-trigger" as "div", { className: "column-toggle-wrap" }, [
        el("button", { type: "button", className: "column-toggle" }, headParts),
      ]),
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
  const board = buildBoard(items, { now: Date.now(), bots, doneClear });
  renderChips(board.bots, board.selected);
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
    const list = section.querySelector(".cards") as HTMLElement;
    const existing = new Map<string, HTMLElement>();
    for (const card of list.querySelectorAll<HTMLElement>(":scope > .card")) {
      existing.set(card.dataset.id ?? "", card);
    }
    const next = column.items.map((item) => {
      const old = existing.get(item.id);
      if (old && old.dataset.sig === signature(item)) {
        const time = old.querySelector<HTMLElement>("time");
        if (time && time.dataset.ts !== String(validTime(item.changedAt) ?? "")) {
          setTime(time, item.changedAt);
        }
        return old;
      }
      return renderCard(item);
    });
    // Reuse unchanged nodes so focus and open panels survive a refresh.
    next.forEach((node, i) => {
      if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null);
    });
    while (list.children.length > next.length) list.lastElementChild?.remove();
    (section.querySelector(".empty") as HTMLElement).hidden = next.length > 0;
  }
  boardEl.setAttribute("aria-busy", "false");
  restoreFocus(spot, before);
}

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
    time.textContent = timeLabel(Number(time.dataset.ts), now);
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

async function refresh() {
  if (refreshing) {
    trailingRefresh = true;
    return;
  }
  refreshing = true;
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
    loadedAt = body.fetchedAt;
    failedAt = null;
    showError(null);
    showWarning(body.warning);
    renderColumns();
  } catch (error) {
    failedAt = Date.now();
    const message =
      error instanceof TypeError ? "The board server is not reachable." : (error as Error).message;
    showError(message);
  } finally {
    refreshing = false;
  }
  tick();
  if (trailingRefresh) {
    trailingRefresh = false;
    void refresh();
    return;
  }
  timer = setTimeout(refresh, nextPollDelay(startedAt, Date.now(), POLL_MS));
}

function setBots(next: string[]) {
  bots = next;
  shownBots = next;
  writeLocal(BOTS_KEY, JSON.stringify(next));
  const search = withBotParam(location.search, next);
  history.replaceState(null, "", `${location.pathname}${search}${location.hash}`);
  if (loadedAt !== null) renderColumns();
  tick();
}

// A click anywhere on a card opens its details, except on the PR link, the item ID (which
// stays selectable so it can be copied), its copy button, or its answer controls.
boardEl.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  if (
    target.closest("a, .item-id, .copy-id, .answer-controls") ||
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
    openDetail(item, COLUMNS.find((c) => c.key === item.status)?.title ?? item.status, () =>
      refresh(),
    );
});

filterEl.addEventListener("valuechange", (event) => {
  const pressed = (event as CustomEvent<{ value: string[] }>).detail.value ?? [];
  event.preventDefault();
  setBots(chipsToBots(shownBots, pressed));
  // The group puts its old value back after a canceled change, so press the chips after that.
  queueMicrotask(() => pressChips(shownBots));
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh();
});

initNewCard(
  (message) => {
    showSavedNotice(message);
    refresh();
  },
  () => refresh(),
);

await customElements.whenDefined("ui-toggle-group");
filterEl.value = bots.length ? [] : [ALL_BOTS];
setInterval(tick, 1000);
refresh();
