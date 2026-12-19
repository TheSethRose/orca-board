import "@ui-sdk/web/avatar";
import "@ui-sdk/web/collapsible";
import "@ui-sdk/web/toggle";
import { buildBoard, type ColumnKey, type Item, type ItemsResponse } from "../board";
import { botHue, botInitials } from "../bots";
import { ALL_BOTS, chipsToBots, initialBots, withBotParam } from "../filter";
import { type Control, type FocusSpot, focusTarget } from "../focus";
import { nextPollDelay, timeLabel, validTime } from "../timing";
import { ARROW_ICON, PR_ICON, STATUS_ICONS } from "./icons";

const POLL_MS = 12_000;
const EXPANDED_KEY = "orca-board:expanded";
const BOTS_KEY = "orca-board:bots";
const DONE_COLLAPSED_KEY = "orca-board:done-collapsed";

const boardEl = document.getElementById("board") as HTMLElement;
const alertEl = document.getElementById("alert") as HTMLElement;
const noticeEl = document.getElementById("notice") as HTMLElement;
const updatedEl = document.getElementById("updated") as HTMLElement;
const filterEl = document.getElementById("bot-filter") as HTMLElement & { value: string[] };

let items: Item[] = [];
let loadedAt: number | null = null;
let failedAt: number | null = null;
let bots = initialBots(location.search, readLocal(BOTS_KEY));
/** The bots the chips show as chosen: `bots` minus names no item has. Empty means All. */
let shownBots = bots;
const expanded = new Set<string>(readExpanded());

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

function readExpanded(): string[] {
  try {
    const value = JSON.parse(sessionStorage.getItem(EXPANDED_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function saveExpanded() {
  sessionStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded]));
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { dataset, ...rest } = props;
  Object.assign(node, rest);
  if (dataset) Object.assign(node.dataset, dataset);
  node.append(...children);
  return node;
}

/** Everything a card shows except its relative time, which the ticker updates in place. */
const signature = (item: Item) =>
  JSON.stringify([item.title, item.status, item.owner, item.assignee, item.doneMeans, item.pr]);

function icon(markup: string, className: string): HTMLElement {
  const span = el("span", { className });
  span.innerHTML = markup;
  return span;
}

function renderAvatar(name: string): HTMLElement {
  const avatar = document.createElement("ui-avatar");
  avatar.className = "avatar";
  avatar.setAttribute("aria-hidden", "true");
  avatar.style.setProperty("--bot-hue", String(botHue(name)));
  const fallback = document.createElement("ui-avatar-fallback");
  fallback.textContent = botInitials(name);
  avatar.append(fallback);
  return avatar;
}

/** Writes a card time, or a dash with no machine-readable date when the time is unusable. */
function setTime(time: HTMLElement, changedAt: unknown) {
  const ms = validTime(changedAt);
  time.dataset.ts = ms === null ? "" : String(ms);
  if (ms === null) {
    time.removeAttribute("datetime");
    time.title = "Time unknown";
  } else {
    const date = new Date(ms);
    time.setAttribute("datetime", date.toISOString());
    time.title = date.toLocaleString();
  }
  time.textContent = timeLabel(ms, Date.now());
}

function renderCard(item: Item): HTMLElement {
  const meta = el("div", { className: "card-meta" }, [
    renderAvatar(item.owner),
    el("span", { className: "owner" }, [item.owner]),
  ]);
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
    [el("h3", { className: "card-title" }, [item.title]), meta],
  );

  if (!item.pr && !item.doneMeans) return card;

  const foot = el("div", { className: "card-foot" });
  if (item.pr) {
    foot.append(
      el(
        "a",
        { className: "pr", href: item.pr.url, target: "_blank", rel: "noopener noreferrer" },
        [
          icon(PR_ICON, "pr-icon"),
          item.pr.number ? `PR #${item.pr.number}` : "Pull request",
          el("span", { className: "sr-only" }, [" (opens in a new tab)"]),
        ],
      ),
    );
  }
  if (!item.doneMeans) {
    card.append(foot);
    return card;
  }

  const collapsible = el("ui-collapsible" as "div", { className: "done-means" });
  collapsible.dataset.id = item.id;
  if (expanded.has(item.id)) collapsible.setAttribute("default-open", "");
  foot.append(
    el("ui-collapsible-trigger" as "div", {}, [
      el("button", { type: "button", className: "done-toggle", title: item.doneMeans }, [
        "Done means",
      ]),
    ]),
  );
  const panel = el("ui-collapsible-panel" as "div", {}, [
    el("p", { className: "done-text" }, [item.doneMeans]),
  ]);
  collapsible.append(foot, panel);
  card.append(collapsible);
  return card;
}

const CONTROLS: Record<Control, string> = { pr: "a.pr", "done-toggle": "button.done-toggle" };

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

/** Builds a column. Done gets a heading button that collapses its cards. */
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
  collapsible.append(
    el("h2", { className: "column-head", tabIndex: -1 }, [
      el("ui-collapsible-trigger" as "div", {}, [
        el("button", { type: "button", className: "column-toggle" }, headParts),
      ]),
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
  const board = buildBoard(items, { now: Date.now(), bots });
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
  for (const time of boardEl.querySelectorAll<HTMLElement>("time[data-ts]")) {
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

function showWarning(message: unknown) {
  const text = typeof message === "string" ? message.trim() : "";
  noticeEl.hidden = text === "";
  noticeEl.textContent = text;
}

let timer: ReturnType<typeof setTimeout> | undefined;
let refreshing = false;

async function refresh() {
  if (refreshing) return;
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

boardEl.addEventListener(
  "openchange",
  (event) => {
    const target = event.target as HTMLElement;
    const id = target.dataset?.id;
    if (!id || target.tagName !== "UI-COLLAPSIBLE") return;
    if ((event as CustomEvent<{ value: boolean }>).detail.value) expanded.add(id);
    else expanded.delete(id);
    saveExpanded();
  },
  { capture: true },
);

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

await customElements.whenDefined("ui-toggle-group");
filterEl.value = bots.length ? [] : [ALL_BOTS];
setInterval(tick, 1000);
refresh();
