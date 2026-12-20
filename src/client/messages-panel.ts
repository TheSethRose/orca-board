import {
  type BotMessage,
  itemLabel,
  MESSAGE_PREVIEW_LINES,
  type MessageCardRef,
  messagesForCard,
  panelFilterForOpen,
  sortBotMessages,
  splitMessageLines,
} from "../board";
import { el, icon, setTime } from "./dom";
import { CLOSE_ICON, MESSAGE_ICON } from "./icons";

/** The panel's elements, by their index.html ids. */
export interface MessagesPanelElements {
  button: HTMLButtonElement;
  panel: HTMLElement;
  backdrop: HTMLElement;
  close: HTMLButtonElement;
  filterBar: HTMLElement;
  filterLabel: HTMLElement;
  clear: HTMLButtonElement;
  state: HTMLElement;
  list: HTMLElement;
}

/** What the panel reads from the board, supplied by the board module. */
export interface MessagesPanelDeps extends MessagesPanelElements {
  getMessages: () => readonly BotMessage[];
  getItems: () => readonly MessageCardRef[];
  /** Whether the last messages read failed; with no messages held the panel says so. */
  isFailed: () => boolean;
  /** Kicks a fresh messages read; the panel re-renders when the board reports new data. */
  loadMessages: () => void;
}

export interface MessagesPanel {
  /** Rebuilds the rows from the current messages and filter. */
  render: () => void;
  isOpen: () => boolean;
  /** Shows the header unread badge at `count` recent messages; at zero the badge hides. */
  setUnreadBadge: (count: number) => void;
  /** Opens the panel filtered to one card, from its badge. */
  openForCard: (card: MessageCardRef) => void;
  /** The small badge button a card shows with its recent message count. */
  badge: (card: MessageCardRef, count: number, label: string) => HTMLElement;
}

function messageRouteLabel(message: BotMessage): string {
  return message.to ? `${message.from} → ${message.to}` : message.from;
}

/**
 * The Messages header panel: a side panel listing recent bot-to-bot messages newest
 * first. The header button always opens it unfiltered; a card badge opens it filtered
 * to that card. Escape, the backdrop, and the close button close it and return focus
 * to the header button. All state lives here so the wiring can be driven in tests.
 */
export function createMessagesPanel(deps: MessagesPanelDeps): MessagesPanel {
  deps.button.prepend(icon(MESSAGE_ICON, "messages-icon", "md"));
  deps.close.innerHTML = CLOSE_ICON;

  let filter: MessageCardRef | null = null;
  const expanded = new Set<string>();
  const full = new Set<string>();

  /** One message row: a header button, and its first lines once opened. */
  function row(message: BotMessage): HTMLElement {
    const isExpanded = expanded.has(message.id);
    const isFull = full.has(message.id);
    const lines = splitMessageLines(message.body);
    const shown = isFull ? lines : lines.slice(0, MESSAGE_PREVIEW_LINES);
    const time = document.createElement("time");
    setTime(time, message.at);
    const head = el(
      "button",
      { type: "button", className: "message-head", ariaExpanded: String(isExpanded) },
      [
        el("span", { className: "message-route" }, [
          el("span", { className: "message-from" }, [messageRouteLabel(message)]),
          time,
        ]),
        el("span", { className: "message-subject" }, [message.subject]),
      ],
    );
    const bodyBox = el("div", { className: "message-body" });
    bodyBox.hidden = !isExpanded;
    const text = el("p", { className: "message-text" }, [shown.join("\n")]);
    bodyBox.append(text);
    if (lines.length > MESSAGE_PREVIEW_LINES) {
      const toggle = el(
        "button",
        { type: "button", className: "message-toggle", ariaExpanded: String(isFull) },
        [isFull ? "Show less" : "Show more"],
      );
      toggle.addEventListener("click", () => {
        const next = !full.has(message.id);
        if (next) full.add(message.id);
        else full.delete(message.id);
        text.textContent = (next ? lines : lines.slice(0, MESSAGE_PREVIEW_LINES)).join("\n");
        toggle.setAttribute("aria-expanded", String(next));
        toggle.textContent = next ? "Show less" : "Show more";
      });
      bodyBox.append(toggle);
    }
    head.addEventListener("click", () => {
      const next = !expanded.has(message.id);
      if (next) expanded.add(message.id);
      else expanded.delete(message.id);
      bodyBox.hidden = !next;
      head.setAttribute("aria-expanded", String(next));
    });
    return el("article", { className: "message-row" }, [head, bodyBox]);
  }

  function render() {
    const messages = deps.getMessages();
    const shown = filter
      ? messagesForCard(messages, filter, deps.getItems())
      : sortBotMessages(messages);
    deps.filterBar.hidden = filter === null;
    if (filter) deps.filterLabel.textContent = itemLabel(filter) ?? filter.id;
    deps.state.hidden = true;
    deps.list.replaceChildren();
    if (deps.isFailed() && !messages.length) {
      deps.state.hidden = false;
      deps.state.textContent = "Could not load messages.";
      return;
    }
    if (!shown.length) {
      deps.state.hidden = false;
      deps.state.textContent = filter ? "No messages for this card." : "No messages.";
      return;
    }
    deps.list.replaceChildren(...shown.map(row));
  }

  function open() {
    deps.panel.hidden = false;
    deps.backdrop.hidden = false;
    render();
    deps.close.focus();
    deps.loadMessages();
  }

  function close() {
    if (deps.panel.hidden) return;
    deps.panel.hidden = true;
    deps.backdrop.hidden = true;
    deps.button.focus();
  }

  deps.button.addEventListener("click", () => {
    if (deps.panel.hidden) {
      // Opening from the header always starts unfiltered, even after a badge visit.
      filter = panelFilterForOpen("header", null);
      open();
    } else close();
  });
  deps.close.addEventListener("click", close);
  deps.backdrop.addEventListener("click", close);
  deps.clear.addEventListener("click", () => {
    filter = null;
    render();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !deps.panel.hidden) {
      event.preventDefault();
      close();
    }
  });

  return {
    render,
    isOpen: () => !deps.panel.hidden,
    setUnreadBadge: (count: number) => {
      const badge = deps.button.querySelector<HTMLElement>(".messages-count");
      if (!badge) return;
      badge.textContent = String(count);
      badge.hidden = count === 0;
      deps.button.setAttribute("aria-label", count > 0 ? `Messages, ${count} recent` : "Messages");
    },
    openForCard: (card) => {
      filter = panelFilterForOpen("badge", card);
      open();
    },
    badge: (card, count, label) => {
      const button = el(
        "button",
        {
          type: "button",
          className: "card-message-badge",
          ariaLabel: `${count} ${count === 1 ? "message" : "messages"} for ${label}`,
        },
        [icon(MESSAGE_ICON, "card-message-icon", "sm"), String(count)],
      );
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        filter = panelFilterForOpen("badge", card);
        open();
      });
      return button;
    },
  };
}
