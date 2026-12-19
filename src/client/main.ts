import "@ui-sdk/web/collapsible";
import "@ui-sdk/web/select";
import { buildBoard, type Item, type ItemsResponse, relativeTime } from "../board";

const POLL_MS = 12_000;
const ALL = "*";
const EXPANDED_KEY = "orca-board:expanded";

const boardEl = document.getElementById("board") as HTMLElement;
const alertEl = document.getElementById("alert") as HTMLElement;
const updatedEl = document.getElementById("updated") as HTMLElement;
const filterEl = document.getElementById("bot-filter") as HTMLElement & { value: string };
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

function renderCard(item: Item): HTMLElement {
  const meta = el("p", { className: "card-meta" }, [
    el("span", { className: "owner" }, [item.owner]),
  ]);
  if (item.assignee) {
    meta.append(
      el("span", { className: "assignee" }, [
        el("span", { className: "sr-only" }, ["assigned to "]),
        item.assignee,
      ]),
    );
  }
  meta.append(
    el(
      "time",
      {
        dateTime: new Date(item.changedAt).toISOString(),
        title: new Date(item.changedAt).toLocaleString(),
        dataset: { ts: String(item.changedAt) },
      },
      [relativeTime(item.changedAt, Date.now())],
    ),
  );

  const card = el(
    "article",
    { className: "card", dataset: { id: item.id, sig: signature(item) } },
    [el("h3", { className: "card-title" }, [item.title]), meta],
  );

  if (item.pr) {
    card.append(
      el(
        "a",
        {
          className: "pr",
          href: item.pr.url,
          target: "_blank",
          rel: "noopener noreferrer",
        },
        [item.pr.number ? `PR #${item.pr.number}` : "Pull request"],
      ),
    );
  }

  if (item.doneMeans) {
    const collapsible = el("ui-collapsible" as "div", { className: "done-means" });
    collapsible.dataset.id = item.id;
    if (expanded.has(item.id)) collapsible.setAttribute("default-open", "");
    const trigger = el("ui-collapsible-trigger" as "div", {}, [
      el("button", { type: "button", className: "done-toggle", title: item.doneMeans }, [
        "Done means",
      ]),
    ]);
    const panel = el("ui-collapsible-panel" as "div", {}, [el("p", {}, [item.doneMeans])]);
    collapsible.append(trigger, panel);
    card.append(collapsible);
  }
  return card;
}

function renderColumns() {
  const board = buildBoard(items, { now: Date.now(), bot });
  renderOptions(board.bots);
  for (const column of board.columns) {
    let section = boardEl.querySelector<HTMLElement>(`section[data-key="${column.key}"]`);
    if (!section) {
      section = el("section", { className: "column", dataset: { key: column.key } }, [
        el("h2", { className: "column-title" }, [
          el("span", {}, [column.title]),
          el("span", { className: "count" }),
        ]),
        el("div", { className: "cards" }),
      ]);
      section.setAttribute("aria-label", column.title);
      boardEl.append(section);
    }
    (section.querySelector(".count") as HTMLElement).textContent = String(column.items.length);
    const list = section.querySelector(".cards") as HTMLElement;
    const existing = new Map<string, HTMLElement>();
    for (const card of list.querySelectorAll<HTMLElement>(":scope > .card")) {
      existing.set(card.dataset.id ?? "", card);
    }
    const next = column.items.map((item) => {
      const old = existing.get(item.id);
      if (old && old.dataset.sig === signature(item)) return old;
      return renderCard(item);
    });
    // Reuse unchanged nodes so focus and open panels survive a refresh.
    next.forEach((node, i) => {
      if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null);
    });
    while (list.children.length > next.length) list.lastElementChild?.remove();
    list.classList.toggle("is-empty", next.length === 0);
  }
  boardEl.setAttribute("aria-busy", "false");
}

function renderOptions(bots: string[]) {
  const names = bot && !bots.includes(bot) ? [...bots, bot].sort() : bots;
  const current = [...optionsEl.querySelectorAll("ui-select-item")].map((n) =>
    n.getAttribute("value"),
  );
  const wanted = [ALL, ...names];
  if (current.join("\n") === wanted.join("\n")) return;
  optionsEl.replaceChildren(
    ...wanted.map((name) => {
      const option = document.createElement("ui-select-item");
      option.setAttribute("value", name);
      option.textContent = name === ALL ? "All bots" : name;
      return option;
    }),
  );
  filterEl.value = bot ?? ALL;
}

function tick() {
  const now = Date.now();
  for (const time of boardEl.querySelectorAll<HTMLElement>("time[data-ts]")) {
    time.textContent = relativeTime(Number(time.dataset.ts), now);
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

let timer: ReturnType<typeof setTimeout> | undefined;
let refreshing = false;

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  clearTimeout(timer);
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
  timer = setTimeout(refresh, POLL_MS);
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
