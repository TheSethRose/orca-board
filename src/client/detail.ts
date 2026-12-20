import { type Item, itemLabel, type ResolvedDependency } from "../board";
import type {
  AutomationDetail,
  AutomationResponse,
  DetailLink,
  ItemDetail,
  ItemDetailResponse,
} from "../detail";
import { historyRows, safeHref } from "../detail-view";
import { renderMarkdown } from "../markdown";
import { answerFeedback, renderAnswerControls } from "./answer";
import {
  type AttachControls,
  filesOf,
  isFieldTarget,
  pasteAttaches,
  renderAttachControls,
  renderAttachments,
} from "./attachment";
import { el, icon, renderAvatar, renderCopyButton, setTime } from "./dom";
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

/** The open detail's attach controls, set by each render; paste and drop attach through it. */
let attachControls: AttachControls | null = null;

/** Drop overlay over the open detail, shown only while files drag over the modal. */
const dropOverlay = el("div", { className: "drop-overlay", hidden: true }, [
  "Drop files to attach",
]);
(dialogEl.querySelector("ui-dialog-content") ?? dialogEl).append(dropOverlay);
let dragDepth = 0;

function hasFiles(event: DragEvent): boolean {
  return [...(event.dataTransfer?.types ?? [])].includes("Files");
}

function hideDropOverlay() {
  dragDepth = 0;
  dropOverlay.hidden = true;
}

// Paste attaches only into the open detail, and never into a field (the answer text box
// included): the paste then belongs to that field. The decision itself is pure and tested.
document.addEventListener("paste", (event) => {
  const files = filesOf(event.clipboardData);
  if (
    !pasteAttaches({
      modalOpen: dialogEl.open,
      inField: isFieldTarget(event.target),
      fileCount: files.length,
    })
  ) {
    return;
  }
  if (!attachControls || attachControls.isBusy()) return;
  event.preventDefault();
  void attachControls.attach(files);
});

// Dropping files anywhere but the open detail does nothing: every handler here checks the
// modal first, and the overlay stays inside it.
dialogEl.addEventListener("dragenter", (event) => {
  if (!dialogEl.open || !hasFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  dropOverlay.hidden = false;
});
dialogEl.addEventListener("dragover", (event) => {
  if (!dialogEl.open || !hasFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  dropOverlay.hidden = false;
});
dialogEl.addEventListener("dragleave", () => {
  if (!dialogEl.open) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.hidden = true;
});
dialogEl.addEventListener("drop", (event) => {
  if (!dialogEl.open) return;
  event.preventDefault();
  hideDropOverlay();
  const files = filesOf(event.dataTransfer);
  if (files.length && attachControls && !attachControls.isBusy()) {
    void attachControls.attach(files);
  }
});

function arrow(): HTMLElement {
  return icon(ARROW_ICON, "assign-arrow", "sm");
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

const outcomeLabel = (status: string) => status.replaceAll("_", " ");

function automationRunRow(run: AutomationDetail["runs"][number]): HTMLElement {
  const row = el("li", {}, [outcomeLabel(run.status)]);
  if (run.at !== null) row.append(" · ", time(run.at));
  if (run.error) row.append(el("span", { className: "automation-run-error" }, [` — ${run.error}`]));
  return row;
}

function automationPanel(detail: AutomationDetail): Node[] {
  const info = detail.automation;
  const schedule = el("p", { className: "automation-line" }, [
    el("span", { className: "automation-key" }, ["Schedule"]),
    info.schedule ?? "Not scheduled",
  ]);
  if (info.enabled !== null) {
    schedule.append(el("span", { className: "tag" }, [info.enabled ? "Active" : "Paused"]));
  }
  const parts: Node[] = [schedule];
  if (!detail.runs.length) {
    parts.push(el("p", { className: "automation-state" }, ["No runs yet."]));
    return parts;
  }
  const latest = detail.runs[0] as AutomationDetail["runs"][number];
  const latestLine = el("p", { className: "automation-line" }, [
    el("strong", {}, ["Latest run:"]),
    outcomeLabel(latest.status),
  ]);
  if (latest.at !== null) latestLine.append(" · ", time(latest.at));
  parts.push(latestLine);
  if (latest.error) {
    parts.push(el("p", { className: "automation-failure" }, [latest.error]));
  }
  if (detail.runs.length > 1) {
    parts.push(
      el(
        "ul",
        { className: "automation-runs" },
        detail.runs.slice(1).map((run) => automationRunRow(run)),
      ),
    );
  }
  return parts;
}

/**
 * One linked automation: its name and state, with a control that loads its runs only when
 * expanded. Opening the details never fetches this; a missing automation and one with no
 * runs each get their own plain line.
 */
function automationRow(itemId: string, entry: DetailLink & { automationId: string }): HTMLElement {
  const id = entry.automationId;
  const mode = el("span", { className: "automation-mode" }, ["Show runs"]);
  const toggle = el("button", { type: "button", className: "automation-toggle" }, [
    el("span", { className: "automation-name" }, [entry.label]),
    ...(entry.state ? [el("span", { className: "tag" }, [entry.state])] : []),
    mode,
  ]);
  toggle.setAttribute("aria-expanded", "false");
  const panel = el("div", { className: "automation-panel" });
  panel.hidden = true;
  let loaded = false;
  let loading = false;
  toggle.addEventListener("click", async () => {
    const expanding = panel.hidden;
    panel.hidden = !expanding;
    toggle.setAttribute("aria-expanded", String(expanding));
    mode.textContent = expanding ? "Hide runs" : "Show runs";
    if (!expanding || loaded || loading) return;
    loading = true;
    toggle.disabled = true;
    panel.replaceChildren(el("p", { className: "automation-state" }, ["Loading"]));
    const fail = () =>
      panel.replaceChildren(
        el("p", { className: "automation-state automation-error", role: "alert" }, [
          "Could not load the automation.",
        ]),
      );
    try {
      const response = await fetch(`/api/automations/${encodeURIComponent(id)}`, {
        cache: "no-store",
      });
      const body = (await response.json().catch(() => null)) as AutomationResponse | null;
      if (current !== itemId) return;
      if (body?.ok) {
        loaded = true;
        panel.replaceChildren(...automationPanel(body.detail));
      } else if (body !== null && !body.ok && body.code === "not_found") {
        loaded = true;
        panel.replaceChildren(
          el("p", { className: "automation-state" }, ["Automation not found."]),
        );
      } else {
        fail();
      }
    } catch {
      if (current === itemId) fail();
    } finally {
      loading = false;
      toggle.disabled = false;
    }
  });
  return el("li", { className: "automation" }, [toggle, panel]);
}

function renderDetail(
  item: ItemDetail,
  onAnswered?: () => void,
  onUncertain?: () => void,
  onOpenItem?: (prerequisite: ResolvedDependency) => void,
): Node[] {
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
  const controls = renderAttachControls({
    itemId: item.id,
    onAttached: () => refreshHistory(item.id, onAnswered),
  });
  attachControls = controls;
  parts.push(controls.root);
  if (item.doneMeans) {
    parts.push(section("Done means", [markdown("detail-text", item.doneMeans)]));
  }
  if (item.description) {
    parts.push(section("Description", [markdown("detail-text", item.description)]));
  }
  const dependencies = item.dependencies;
  if (
    dependencies &&
    (dependencies.prerequisites.length || dependencies.loop || dependencies.invalid)
  ) {
    const chain: Node[] = [];
    if (dependencies.loop) {
      chain.push(el("p", { className: "dependency-loop" }, ["Dependency loop."]));
    }
    if (dependencies.invalid) {
      chain.push(el("p", { className: "dependency-invalid" }, ["Malformed Depends on line."]));
    }
    if (dependencies.prerequisites.length) {
      const rows = dependencies.prerequisites.map((prerequisite) => {
        const row = el("li", { className: "detail-row dependency-row" });
        if (prerequisite.itemId && onOpenItem) {
          const button = el("button", { type: "button", className: "dependency-link" }, [
            prerequisite.label,
          ]);
          button.addEventListener("click", () => onOpenItem(prerequisite));
          row.append(button);
        } else {
          row.append(el("span", {}, [prerequisite.label]));
        }
        row.append(
          el("span", { className: "tag" }, [
            prerequisite.missing ? "Missing" : (prerequisite.statusLabel ?? "Unknown"),
          ]),
        );
        if (prerequisite.title) {
          row.append(el("span", { className: "detail-row-text" }, [prerequisite.title]));
        }
        return row;
      });
      chain.push(el("ul", { className: "detail-list" }, rows));
    }
    parts.push(section("Depends on", chain));
  }
  if (item.prs.length) {
    const rows = item.prs.map((pr) => {
      const prIcon = icon(PR_ICON, "pr-icon", "sm");
      const row = el("li", { className: "detail-row" }, [
        link(pr.url, [prIcon, pr.number ? `PR #${pr.number}` : "Pull request"]),
      ]);
      if (pr.state) row.append(el("span", { className: "tag" }, [pr.state]));
      if (pr.title) row.append(el("span", { className: "detail-row-text" }, [pr.title]));
      return row;
    });
    parts.push(section("Pull requests", [el("ul", { className: "detail-list" }, rows)]));
  }
  const automations = item.links.filter(
    (entry): entry is DetailLink & { automationId: string } =>
      entry.kind === "automation" && entry.automationId !== null,
  );
  const plainLinks = item.links.filter(
    (entry) => !(entry.kind === "automation" && entry.automationId !== null),
  );
  if (plainLinks.length) {
    const rows = plainLinks.map((entry) => {
      const row = el("li", { className: "detail-row" }, [
        link(entry.url, [entry.label]),
        el("span", { className: "tag" }, [entry.kind]),
      ]);
      if (entry.state) row.append(el("span", { className: "detail-row-text" }, [entry.state]));
      return row;
    });
    parts.push(section("Links", [el("ul", { className: "detail-list" }, rows)]));
  }
  if (automations.length) {
    parts.push(
      section("Automations", [
        el(
          "ul",
          { className: "detail-list automation-list" },
          automations.map((entry) => automationRow(item.id, entry)),
        ),
      ]),
    );
  }
  const history = historySection(item);
  if (history) parts.push(history);
  return parts;
}

/** The History section: every event newest first, comment attachments under their comment. */
function historySection(item: ItemDetail): HTMLElement | null {
  const history = historyRows(item.history);
  if (!history.length) return null;
  const rows = history.map((row) => {
    const entry = el("li", { className: row.isComment ? "event is-comment" : "event" }, [
      el("div", { className: "event-head" }, [
        el("span", { className: "event-who" }, [row.who]),
        time(row.at),
      ]),
      markdown("event-text", row.text),
    ]);
    if (row.attachments.length) entry.append(renderAttachments(item.id, row.attachments));
    return entry;
  });
  const built = section("History", [el("ol", { className: "history" }, rows)]);
  built.classList.add("history-section");
  return built;
}

/**
 * Re-reads the open item and swaps only its History section, so new attachments appear
 * without a reload and without touching the answer box or its draft. The board behind
 * refreshes through the same callback an answer uses.
 */
async function refreshHistory(id: string, onAnswered?: () => void) {
  try {
    const response = await fetch(`/api/items/${encodeURIComponent(id)}`, { cache: "no-store" });
    const body = (await response.json().catch(() => null)) as ItemDetailResponse | null;
    if (current !== id || !body?.ok) return;
    const rebuilt = historySection(body.item);
    const existing = bodyEl.querySelector(".history-section");
    if (existing && rebuilt) existing.replaceWith(rebuilt);
    else if (rebuilt) bodyEl.append(rebuilt);
    else existing?.remove();
    titleEl.textContent = body.item.title;
  } catch {
    return;
  }
  onAnswered?.();
}

async function load(
  id: string,
  onAnswered?: () => void,
  onUncertain?: () => void,
  onOpenItem?: (prerequisite: ResolvedDependency) => void,
) {
  let message: string;
  try {
    const response = await fetch(`/api/items/${encodeURIComponent(id)}`, { cache: "no-store" });
    const body = (await response.json().catch(() => null)) as ItemDetailResponse | null;
    if (current !== id) return;
    if (body?.ok) {
      bodyEl.replaceChildren(...renderDetail(body.item, onAnswered, onUncertain, onOpenItem));
      titleEl.textContent = body.item.title;
      bodyEl.removeAttribute("aria-busy");
      return;
    }
    message = body?.error ?? `The board server answered ${response.status}.`;
  } catch {
    if (current !== id) return;
    message = "The board server is not reachable.";
  }
  attachControls = null;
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
export function openDetail(
  item: Item,
  columnTitle: string,
  onAnswered?: () => void,
  onOpenItem?: (prerequisite: ResolvedDependency) => void,
) {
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
  load(item.id, onAnswered, onAnswered, onOpenItem);
}

// If the card was redrawn while the modal was open, the dialog can't return focus to the old
// button, so send it to the card's current button.
dialogEl.addEventListener("openchangecomplete", (event) => {
  if ((event as CustomEvent<{ value: boolean }>).detail.value) return;
  hideDropOverlay();
  attachControls = null;
  if (!current) return;
  const id = current;
  current = null;
  if (document.activeElement && document.activeElement !== document.body) return;
  document
    .querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"] button.card-open`)
    ?.focus();
});
