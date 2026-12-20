export interface ViewMenu {
  /** Closes the menu; with `returnFocus` focus goes back to the View button. */
  close: (returnFocus: boolean) => void;
  isOpen: () => boolean;
}

/**
 * The header View menu: one button opening a small menu that holds the
 * Columns, Hide bots and Snoozed buttons. Opening it runs `onOpen` first, so
 * the caller closes any peer overlay view through the shared hook and exactly
 * one overlay is ever open. Picking an item closes the menu without moving
 * focus, so the picker's own focus handling wins. Escape closes and returns
 * focus to the View button; a press outside closes without stealing focus.
 */
export function createViewMenu(config: {
  button: HTMLButtonElement;
  menu: HTMLElement;
  /** Runs before the menu opens, so the caller can close any peer overlay view first. */
  onOpen?: () => void;
  /** False while a picker panel is open: its Escape handling runs instead. */
  escapeEnabled?: () => boolean;
}): ViewMenu {
  const viewMenu: ViewMenu = {
    isOpen: () => !config.menu.hidden,
    close: (returnFocus: boolean) => {
      if (config.menu.hidden) return;
      config.menu.hidden = true;
      config.button.setAttribute("aria-expanded", "false");
      if (returnFocus) config.button.focus();
    },
  };

  config.button.addEventListener("click", () => {
    if (!config.menu.hidden) {
      viewMenu.close(false);
      return;
    }
    config.onOpen?.();
    config.menu.hidden = false;
    config.button.setAttribute("aria-expanded", "true");
    const first = config.menu.querySelector<HTMLButtonElement>("button");
    if (first) first.focus();
    else config.menu.focus();
  });

  for (const item of config.menu.querySelectorAll("button")) {
    item.addEventListener("click", () => viewMenu.close(false));
  }

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || config.menu.hidden) return;
    if (config.escapeEnabled && !config.escapeEnabled()) return;
    event.preventDefault();
    viewMenu.close(true);
  });
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (config.menu.hidden) return;
      const target = event.target as Node;
      if (!config.menu.contains(target) && !config.button.contains(target)) {
        viewMenu.close(false);
      }
    },
    true,
  );

  return viewMenu;
}
