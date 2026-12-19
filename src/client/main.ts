import "@ui-sdk/web/avatar";
import "@ui-sdk/web/collapsible";
import "@ui-sdk/web/select";
import { buildBoard, type Item, type ItemsResponse } from "../board";
import { botHue, botInitials } from "../bots";
import { type Control, type FocusSpot, focusTarget } from "../focus";
import { nextPollDelay, timeLabel, validTime } from "../timing";
import { ARROW_ICON, PR_ICON, STATUS_ICONS } from "./icons";

const POLL_MS = 12_000;
const ALL = "*";
const EXPANDED_KEY = "orca-board:expanded";

const boardEl = document.getElementById("board") as HTMLElement;
const alertEl = document.getElementById("alert") as HTMLElement;
const noticeEl = document.getElementById("notice") as HTMLElement;
const updatedEl = document.getElementById("updated") as HTMLElement;
const filterEl = document.getElementById("bot-filter") as HTMLElement & {
  value: string;
  open: boolean;
};
const optionsEl = document.getElementById("bot-options") as HTMLElement;

let items: Item[] = [];
let loadedAt: number | null = null;
let failedAt: number | null = null;
let bot = new URLSearchParams(location.search).get("bot") || null;
const expanded = new Set<string>(readExpanded());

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
  const node =
    "card" in target
      ? card?.querySelector<HTMLElement>(CONTROLS[target.control])
      : boardEl.querySelector<HTMLElement>(`section[data-key="${target.column}"] .column-head`);
  node?.focus();
}

function renderColumns() {
  const spot = focusSpot();
  const before = document.activeElement;
  const board = buildBoard(items, { now: Date.now(), bot });
  renderOptions(board.bots);
  for (const column of board.columns) {
    let section = boardEl.querySelector<HTMLElement>(`section[data-key="${column.key}"]`);
    if (!section) {
      const empty = el("div", { className: "empty" }, [
        icon(STATUS_ICONS[column.key], "empty-icon"),
        column.key === "needs_you" ? "All clear" : "None",
      ]);
      section = el("section", { className: "column", dataset: { key: column.key } }, [
        el("h2", { className: "column-head", tabIndex: -1 }, [
          icon(STATUS_ICONS[column.key], "status-icon"),
          el("span", { className: "column-title" }, [column.title]),
          el("span", { className: "count" }, [
            el("span", { className: "count-value" }),
            el("span", { className: "sr-only" }, [" items"]),
          ]),
        ]),
        el("div", { className: "cards" }),
        empty,
      ]);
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

function renderOptions(bots: string[]) {
  const names = bot && !bots.includes(bot) ? [...bots, bot].sort() : bots;
  const nodes = [...optionsEl.querySelectorAll<HTMLElement>("ui-select-item")];
  const current = nodes.map((n) => n.getAttribute("value") ?? "");
  const wanted = [ALL, ...names];
  if (current.join("\n") === wanted.join("\n")) return;
  const active = document.activeElement as HTMLElement | null;
  const focused = active && nodes.includes(active) ? active.getAttribute("value") : null;
  optionsEl.replaceChildren(
    ...wanted.map((name) => {
      const option = document.createElement("ui-select-item");
      option.setAttribute("value", name);
      option.textContent = name === ALL ? "All bots" : name;
      return option;
    }),
  );
  filterEl.value = bot ?? ALL;
  // The select keeps focus on an option that is still listed. When the focused one is gone,
  // close the list and return focus to the filter button.
  if (focused === null || wanted.includes(focused)) return;
  requestAnimationFrame(() => {
    filterEl.open = false;
    filterEl.querySelector<HTMLElement>(".filter-trigger")?.focus();
  });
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

function setBot(next: string | null) {
  bot = next;
  const url = new URL(location.href);
  if (bot) url.searchParams.set("bot", bot);
  else url.searchParams.delete("bot");
  history.replaceState(null, "", url);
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
  const value = (event as CustomEvent<{ value: string | null }>).detail.value;
  setBot(!value || value === ALL ? null : value);
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh();
});

await customElements.whenDefined("ui-select");
filterEl.value = bot ?? ALL;
setInterval(tick, 1000);
refresh();
