import { botHue, botInitials } from "../bots";
import { timeLabel, validTime } from "../timing";

export function el<K extends keyof HTMLElementTagNameMap>(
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

export function icon(markup: string, className: string): HTMLElement {
  const span = el("span", { className });
  span.innerHTML = markup;
  return span;
}

export function renderAvatar(name: string): HTMLElement {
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
export function setTime(time: HTMLElement, changedAt: unknown) {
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
