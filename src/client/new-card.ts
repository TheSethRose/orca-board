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

(document.getElementById("new-card-close") as HTMLElement).innerHTML = CLOSE_ICON;

let saving = false;

function showError(message: string | null) {
  errorEl.hidden = message === null;
  errorEl.textContent = message ?? "";
}

/** Wires the New card button and modal. `onSaved` runs after a successful save, with its notice. */
export function initNewCard(onSaved: (message: string) => void) {
  openButton.addEventListener("click", () => {
    showError(null);
    if (!dialogEl.open) dialogEl.api.open();
  });

  document.getElementById("new-card-cancel")?.addEventListener("click", () => {
    if (!saving) dialogEl.api.close();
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
    submitEl.disabled = true;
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
      submitEl.disabled = false;
      submitEl.textContent = "Save card";
    }
  });
}
