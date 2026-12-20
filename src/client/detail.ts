import { type Item, itemLabel } from "../board";
import type { ItemDetail, ItemDetailResponse } from "../detail";
import { historyRows, safeHref } from "../detail-view";
import { renderMarkdown } from "../markdown";
import { answerFeedback, renderAnswerControls } from "./answer";
import { el, renderAvatar, renderCopyButton, setTime } from "./dom";
import { ARROW_ICON, CLOSE_ICON, PR_ICON } from "./icons";

type Dialog = HTMLElement & { open: boolean; api: { open: () => unknown } };

const dialogEl = document.getElementById("detail") as Dialog;
const titleEl = document.getElementById("detail-title") as HTMLElement;
const bodyEl = document.getElementById("detail-body") as HTMLElement;

const closeEl = document.getElementById("detail-close") as HTMLButtonElement;
closeEl.innerHTML = CLOSE_ICON;

/**
 * Locks the modal while an answer submission is in flight, so it cannot be dismissed
 * mid-send and lose its feedback or draft: the same dismissible=false plus disabled
 * controls pattern as the New card modal.
 */
let detailLocked = false;
function setDetailLocked(locked: boolean) {
  if (detailLocked === locked) return;
  detailLocked = locked;
  closeEl.toggleAttribute("disabled", locked);
  if (locked) dialogEl.setAttribute("dismissible", "false");
  else dialogEl.removeAttribute("dismissible");
}

/** The item the modal shows. A newer open makes older replies stale. */
let current: string | null = null;

function arrow(): HTMLElement {
  const span = el("span", { className: "assign-arrow" });
  span.innerHTML = ARROW_ICON;
  return span;
}

function time(ms: number | null): HTMLElement {
  const node = document.createElement("time");
  setTime(node, ms);
  return node;
}

function markdown(className: string, text: string): HTMLElement {
  const node = el("div", { className: `${className} markdown` });
  node.innerHTML = renderMarkdown(text);
  return node;
}

function section(title: string, children: (Node | string)[]): HTMLElement {
  return el("section", { className: "detail-section" }, [
    el("h3", { className: "detail-heading" }, [title]),
    ...children,
  ]);
}

function link(url: string | null, children: (Node | string)[]): HTMLElement {
  const href = safeHref(url);
  if (!href) return el("span", {}, children);
  return el("a", { href, target: "_blank", rel: "noopener noreferrer" }, [
    ...children,
    el("span", { className: "sr-only" }, [" (opens in a new tab)"]),
  ]);
}

function summary(
  status: string,
  key: string,
  owner: string,
  number: number | null,
  assignee: string | null,
  at: number | null,
) {
  const row = el("div", { className: "detail-meta" }, [
    el("span", { className: "status-pill", dataset: { status: key } }, [status]),
    renderAvatar(owner),
    el("span", { className: "owner" }, [owner]),
  ]);
  const label = itemLabel({ owner, number });
  if (label) {
    row.append(el("span", { className: "item-id" }, [label]), renderCopyButton(label));
  }
  if (assignee) {
    row.append(
      arrow(),
      el("span", { className: "assignee" }, [
        el("span", { className: "sr-only" }, ["assigned to "]),
        assignee,
      ]),
    );
  }
  row.append(time(at));
  return row;
}

function renderDetail(item: ItemDetail, onAnswered?: () => void, onUncertain?: () => void): Node[] {
  const parts: Node[] = [
    summary(item.statusLabel, item.status, item.owner, item.number, item.assignee, item.changedAt),
  ];
  if (answerFeedback(item.id) || (item.status === "needs_you" && item.question)) {
    parts.push(
      renderAnswerControls({
        itemId: item.id,
        question: item.status === "needs_you" ? item.question : null,
        onSent: () => onAnswered?.(),
        onUncertain: () => onUncertain?.(),
        onSendingChange: (sending) => setDetailLocked(sending),
      }),
    );
  }
  if (item.doneMeans) {
    parts.push(section("Done means", [markdown("detail-text", item.doneMeans)]));
  }
  if (item.description) {
    parts.push(section("Description", [markdown("detail-text", item.description)]));
  }
  if (item.prs.length) {
    const rows = item.prs.map((pr) => {
      const prIcon = el("span", { className: "pr-icon" });
      prIcon.innerHTML = PR_ICON;
      const row = el("li", { className: "detail-row" }, [
        link(pr.url, [prIcon, pr.number ? `PR #${pr.number}` : "Pull request"]),
      ]);
      if (pr.state) row.append(el("span", { className: "tag" }, [pr.state]));
      if (pr.title) row.append(el("span", { className: "detail-row-text" }, [pr.title]));
      return row;
    });
    parts.push(section("Pull requests", [el("ul", { className: "detail-list" }, rows)]));
  }
  if (item.links.length) {
    const rows = item.links.map((entry) => {
      const row = el("li", { className: "detail-row" }, [
        link(entry.url, [entry.label]),
        el("span", { className: "tag" }, [entry.kind]),
      ]);
      if (entry.state) row.append(el("span", { className: "detail-row-text" }, [entry.state]));
      return row;
    });
    parts.push(section("Links", [el("ul", { className: "detail-list" }, rows)]));
  }
  const history = historyRows(item.history);
  if (history.length) {
    const rows = history.map((row) =>
      el("li", { className: row.isComment ? "event is-comment" : "event" }, [
        el("div", { className: "event-head" }, [
          el("span", { className: "event-who" }, [row.who]),
          time(row.at),
        ]),
        markdown("event-text", row.text),
      ]),
    );
    parts.push(section("History", [el("ol", { className: "history" }, rows)]));
  }
  return parts;
}

async function load(id: string, onAnswered?: () => void, onUncertain?: () => void) {
  let message: string;
  try {
    const response = await fetch(`/api/items/${encodeURIComponent(id)}`, { cache: "no-store" });
    const body = (await response.json().catch(() => null)) as ItemDetailResponse | null;
    if (current !== id) return;
    if (body?.ok) {
      bodyEl.replaceChildren(...renderDetail(body.item, onAnswered, onUncertain));
      titleEl.textContent = body.item.title;
      bodyEl.removeAttribute("aria-busy");
      return;
    }
    message = body?.error ?? `The board server answered ${response.status}.`;
  } catch {
    if (current !== id) return;
    message = "The board server is not reachable.";
  }
  bodyEl.removeAttribute("aria-busy");
  bodyEl.querySelector(".detail-loading")?.remove();
  bodyEl.append(
    el("div", { className: "detail-error", role: "alert" }, [
      el("strong", {}, ["Can't load details."]),
      el("span", {}, [message]),
    ]),
  );
}

/**
 * Opens the details modal for a card: the list data shows at once, then the full details load.
 * `onAnswered` runs after an answer sent from the modal, so the board behind can refresh.
 */
export function openDetail(item: Item, columnTitle: string, onAnswered?: () => void) {
  setDetailLocked(false);
  current = item.id;
  titleEl.textContent = item.title;
  bodyEl.setAttribute("aria-busy", "true");
  bodyEl.replaceChildren(
    summary(columnTitle, item.status, item.owner, item.number, item.assignee, item.changedAt),
    el("p", { className: "detail-loading" }, ["Loading"]),
  );
  if (!dialogEl.open) dialogEl.api.open();
  // An uncertain outcome refreshes the board behind the modal, like a confirmed one.
  load(item.id, onAnswered, onAnswered);
}

// If the card was redrawn while the modal was open, the dialog can't return focus to the old
// button, so send it to the card's current button.
dialogEl.addEventListener("openchangecomplete", (event) => {
  if ((event as CustomEvent<{ value: boolean }>).detail.value || !current) return;
  const id = current;
  current = null;
  if (document.activeElement && document.activeElement !== document.body) return;
  document
    .querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"] button.card-open`)
    ?.focus();
});
