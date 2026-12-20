import type { NewCardResponse } from "../new-card";
import { CLOSE_ICON } from "./icons";

type Dialog = HTMLElement & {
  open: boolean;
  api: { open: () => unknown; close: () => unknown };
};

const dialogEl = document.getElementById("new-card") as Dialog;
const openButton = document.getElementById("new-card-open") as HTMLButtonElement;
const formEl = document.getElementById("new-card-form") as HTMLFormElement;
const titleEl = document.getElementById("new-card-title") as HTMLInputElement;
const detailsEl = document.getElementById("new-card-details") as HTMLTextAreaElement;
const errorEl = document.getElementById("new-card-error") as HTMLElement;
const submitEl = document.getElementById("new-card-submit") as HTMLButtonElement;
const cancelEl = document.getElementById("new-card-cancel") as HTMLButtonElement;
const closeEl = document.getElementById("new-card-close") as HTMLButtonElement;
const lockable: HTMLElement[] = [titleEl, detailsEl, submitEl, cancelEl, closeEl];

(document.getElementById("new-card-close") as HTMLElement).innerHTML = CLOSE_ICON;

let saving = false;

/** Locks every control while a save runs, so the dialog cannot be dismissed mid-save. */
function setLocked(locked: boolean) {
  for (const el of lockable) el.toggleAttribute("disabled", locked);
  if (locked) dialogEl.setAttribute("dismissible", "false");
  else dialogEl.removeAttribute("dismissible");
}

function showError(message: string | null) {
  errorEl.hidden = message === null;
  errorEl.textContent = message ?? "";
}

/**
 * Wires the New card button and modal. `onSaved` runs after a successful save, with its
 * notice. `onUncertain` runs after a save the server could not confirm, when the board
 * behind the modal should refresh so the user can see whether the card landed.
 */
export function initNewCard(onSaved: (message: string) => void, onUncertain: () => void) {
  openButton.addEventListener("click", () => {
    showError(null);
    if (!dialogEl.open) dialogEl.api.open();
  });

  cancelEl.addEventListener("click", () => {
    if (!saving) dialogEl.api.close();
  });

  closeEl.addEventListener("click", (event) => {
    if (saving) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  formEl.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (saving) return;
    const title = titleEl.value.trim();
    if (!title) {
      showError("A title is required.");
      titleEl.focus();
      return;
    }
    saving = true;
    setLocked(true);
    submitEl.textContent = "Saving…";
    showError(null);
    try {
      const response = await fetch("/api/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, details: detailsEl.value }),
        cache: "no-store",
      });
      const body = (await response.json().catch(() => null)) as NewCardResponse | null;
      if (!body?.ok) {
        showError(
          body && !body.ok
            ? body.error
            : `The board server answered ${response.status}. The card was not saved.`,
        );
        // The card may already be saved: keep this draft open and refresh the board behind
        // the modal, so checking the board never means trusting a stale list.
        if (body && !body.ok && body.code === "uncertain") onUncertain();
        return;
      }
      formEl.reset();
      dialogEl.api.close();
      onSaved(
        body.woken
          ? "Saved. Chief has been woken."
          : "Saved. Chief will pick it up at the next sweep.",
      );
    } catch {
      showError("The board server is not reachable. The card was not saved.");
    } finally {
      saving = false;
      setLocked(false);
      submitEl.textContent = "Save card";
    }
  });
}
