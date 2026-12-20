import { botHue, botInitials } from "../bots";
import { timeLabel, validTime } from "../timing";
import { CHECK_ICON, COPY_ICON } from "./icons";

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

export type IconSize = "sm" | "md" | "lg";

/**
 * Wraps an icon's svg markup in a span sized by the one icon scale
 * (.icon-sm/.icon-md/.icon-lg from --icon-sm/--icon-md/--icon-lg).
 * Decorative by default: the wrapper and the svg both carry aria-hidden,
 * so a button holding only this icon must carry its own aria-label.
 */
export function icon(markup: string, className: string, size: IconSize = "sm"): HTMLElement {
  const span = el("span", { className: `${className} icon icon-${size}` });
  span.setAttribute("aria-hidden", "true");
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

/**
 * A copy button next to an item ID: copies the full ID, shows a check for a moment, then reverts.
 * The click stops here so a card never opens its details or takes focus for it.
 */
export function renderCopyButton(text: string): HTMLElement {
  const glyph = icon(COPY_ICON, "copy-icon", "sm");
  const live = el("span", { className: "sr-only" });
  live.setAttribute("aria-live", "polite");
  const button = el("button", { type: "button", className: "copy-id" }, [glyph]);
  button.setAttribute("aria-label", "Copy item ID");
  let timer: ReturnType<typeof setTimeout> | undefined;
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    glyph.innerHTML = CHECK_ICON;
    live.textContent = "Copied";
    button.classList.add("is-copied");
    clearTimeout(timer);
    timer = setTimeout(() => {
      glyph.innerHTML = COPY_ICON;
      live.textContent = "";
      button.classList.remove("is-copied");
    }, 1_500);
  });
  return el("span", { className: "copy-control" }, [button, live]);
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
