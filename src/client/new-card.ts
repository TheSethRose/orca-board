import type { NewCardResponse } from "../new-card";
import { CLOSE_ICON } from "./icons";

type Dialog = HTMLElement & {
  open: boolean;
  api: { open: () => unknown; close: () => unknown };
};

/** The bot a new card goes to by default, matching the server's default. */
export const NEW_CARD_DEFAULT_BOT = "Chief";

/** The default done-means text for a Chief card, matching the server's default. */
export const NEW_CARD_CHIEF_DONE_MEANS = "Chief routes it and links the work";

/** The form's elements, by their index.html ids. */
export interface NewCardElements {
  dialog: Dialog;
  openButton: HTMLButtonElement;
  form: HTMLFormElement;
  title: HTMLInputElement;
  bot: HTMLInputElement;
  botList: HTMLElement;
  details: HTMLTextAreaElement;
  doneMeans: HTMLInputElement;
  error: HTMLElement;
  submit: HTMLButtonElement;
  cancel: HTMLButtonElement;
  close: HTMLButtonElement;
}

/** What the form reads from the board, supplied by the board module. */
export interface NewCardDeps extends NewCardElements {
  /** Runs after a successful save, with its notice. */
  onSaved: (message: string) => void;
  /** Runs after a save the server could not confirm, when the board behind the modal should refresh. */
  onUncertain: () => void;
  /** The board's known bots, the same list the header filter uses. Chief is always offered. */
  getKnownBots?: () => readonly string[];
  /** The save call, or the page's fetch when omitted. */
  fetchFn?: typeof fetch;
  /** Makes the save key for a new save attempt, or a random one when omitted. */
  makeKey?: () => string;
}

function makeSaveKey(): string {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject?.randomUUID) return cryptoObject.randomUUID();
  if (cryptoObject?.getRandomValues) {
    const bytes = new Uint8Array(16);
    cryptoObject.getRandomValues(bytes);
    return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  return `save-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * Wires the New card button and form. All state lives here so the form can be
 * driven in tests. A bot choice and its done-means text belong to this one
 * save: opening the form again starts from Chief and the default text, and
 * nothing here is stored for the next card.
 *
 * The done-means field starts on the default text for the chosen bot. While
 * that text is untouched, changing the bot swaps in that bot's default text;
 * once the user edits it, bot changes leave it alone. A Chief card keeps the
 * server's exact default text, and another bot gets the same sentence with
 * its name, so an untouched field never sends Chief's wording to another bot.
 * Cleared or edited text is sent as entered; the server trims the ends.
 *
 * Each save attempt carries a key made when the form is first submitted. A
 * retry of the same draft reuses that key, so a save whose reply was lost
 * repeats instead of making a second card or wake. A definite refusal (400
 * or 409) or a successful save clears the key: the next submit, and the next
 * time the form opens, starts with a fresh one. Closing the form also clears
 * it, since reopening is a new form session.
 */
export function createNewCard(deps: NewCardDeps) {
  const lockable: HTMLElement[] = [
    deps.title,
    deps.bot,
    deps.details,
    deps.doneMeans,
    deps.submit,
    deps.cancel,
    deps.close,
  ];
  deps.close.innerHTML = CLOSE_ICON;

  let saving = false;
  let pendingKey: string | null = null;
  let prefilledDoneMeans = NEW_CARD_CHIEF_DONE_MEANS;

  /** Locks every control while a save runs, so the dialog cannot be dismissed mid-save. */
  function setLocked(locked: boolean) {
    for (const el of lockable) el.toggleAttribute("disabled", locked);
    if (locked) deps.dialog.setAttribute("dismissible", "false");
    else deps.dialog.removeAttribute("dismissible");
  }

  function showError(message: string | null) {
    deps.error.hidden = message === null;
    deps.error.textContent = message ?? "";
  }

  /** The known bots for the picker: the board's list, with Chief always present. */
  function knownBots(): string[] {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const name of deps.getKnownBots?.() ?? []) {
      const trimmed = name.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      names.push(trimmed);
    }
    if (!names.some((name) => name.toLowerCase() === NEW_CARD_DEFAULT_BOT.toLowerCase())) {
      names.unshift(NEW_CARD_DEFAULT_BOT);
    }
    return names;
  }

  function refreshBotOptions() {
    const options = knownBots().map((name) => {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      return option;
    });
    deps.botList.replaceChildren(...options);
  }

  /** The known bot matching this name, in its listed spelling, or null. */
  function canonicalBot(name: string): string | null {
    const wanted = name.trim().toLowerCase();
    if (!wanted) return null;
    return knownBots().find((candidate) => candidate.toLowerCase() === wanted) ?? null;
  }

  /** The default done-means wording for this bot name as entered. */
  function defaultDoneMeans(rawBot: string): string {
    const entered = rawBot.trim() || NEW_CARD_DEFAULT_BOT;
    const bot = canonicalBot(entered) ?? entered;
    return bot.toLowerCase() === NEW_CARD_DEFAULT_BOT.toLowerCase()
      ? NEW_CARD_CHIEF_DONE_MEANS
      : `${bot} routes it and links the work`;
  }

  function resetBotAndDoneMeans() {
    deps.bot.value = NEW_CARD_DEFAULT_BOT;
    prefilledDoneMeans = NEW_CARD_CHIEF_DONE_MEANS;
    deps.doneMeans.value = prefilledDoneMeans;
  }

  /**
   * Follows the bot with fresh default done-means wording, but only while the
   * field still holds the wording this form put there. Edited or cleared text
   * belongs to the user and is never overwritten.
   */
  function followBotWithDoneMeans(commit: boolean) {
    if (deps.doneMeans.value !== prefilledDoneMeans) return;
    if (!commit && canonicalBot(deps.bot.value) === null && deps.bot.value.trim() !== "") return;
    prefilledDoneMeans = defaultDoneMeans(deps.bot.value);
    deps.doneMeans.value = prefilledDoneMeans;
  }

  deps.bot.addEventListener("input", () => followBotWithDoneMeans(false));
  deps.bot.addEventListener("change", () => followBotWithDoneMeans(true));

  deps.openButton.addEventListener("click", () => {
    showError(null);
    // Opening is a new form session: a fresh key, and the defaults again.
    pendingKey = null;
    refreshBotOptions();
    resetBotAndDoneMeans();
    if (!deps.dialog.open) deps.dialog.api.open();
  });

  deps.cancel.addEventListener("click", () => {
    if (!saving) {
      pendingKey = null;
      deps.dialog.api.close();
    }
  });

  deps.close.addEventListener("click", (event) => {
    if (saving) {
      event.preventDefault();
      event.stopPropagation();
    } else {
      pendingKey = null;
    }
  });

  deps.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (saving) return;
    const title = deps.title.value.trim();
    if (!title) {
      showError("A title is required.");
      deps.title.focus();
      return;
    }
    pendingKey ??= deps.makeKey?.() ?? makeSaveKey();
    const idempotencyKey = pendingKey;
    saving = true;
    setLocked(true);
    deps.submit.textContent = "Saving…";
    showError(null);
    try {
      const init: RequestInit = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title,
          details: deps.details.value,
          bot: deps.bot.value.trim(),
          doneMeans: deps.doneMeans.value,
          idempotencyKey,
        }),
        cache: "no-store",
      };
      const response = deps.fetchFn
        ? await deps.fetchFn("/api/items", init)
        : await fetch("/api/items", init);
      const body = (await response.json().catch(() => null)) as NewCardResponse | null;
      if (!body?.ok) {
        // A definite refusal is not remembered by the server, so the corrected
        // or next save gets a fresh key instead of reusing this one. A 409 means
        // this key already saved a different card: show the refusal once, refresh
        // the board behind the form, and never retry it on its own.
        if (response.status === 400 || response.status === 409) pendingKey = null;
        showError(
          body && !body.ok
            ? body.error
            : `The board server answered ${response.status}. The card was not saved.`,
        );
        // The card may already be saved: keep this draft open and refresh the board behind
        // the modal, so checking the board never means trusting a stale list.
        if ((body && !body.ok && body.code === "uncertain") || response.status === 409) {
          deps.onUncertain();
        }
        return;
      }
      pendingKey = null;
      const enteredBot = deps.bot.value.trim();
      deps.form.reset();
      deps.title.value = "";
      deps.details.value = "";
      resetBotAndDoneMeans();
      deps.dialog.api.close();
      // The reply names the bot the card actually landed on, in its stored
      // spelling. That name, not the typed text, is what the notice shows.
      const recipient =
        typeof body.bot === "string" && body.bot.trim() !== ""
          ? body.bot
          : enteredBot || NEW_CARD_DEFAULT_BOT;
      deps.onSaved(
        body.woken
          ? `Saved for ${recipient}. ${recipient} has been woken.`
          : `Saved for ${recipient}. ${recipient} will pick it up at the next sweep.`,
      );
    } catch {
      // The reply may have been lost after the server saved: this same draft
      // keeps its key, so submitting again repeats that save instead of
      // making a second card.
      showError("The board server is not reachable. The card was not saved.");
    } finally {
      saving = false;
      setLocked(false);
      deps.submit.textContent = "Save card";
    }
  });

  refreshBotOptions();
  resetBotAndDoneMeans();

  return { refreshBotOptions };
}

/**
 * Wires the New card button and modal from the page's elements. `onSaved` runs
 * after a successful save, with its notice. `onUncertain` runs after a save
 * the server could not confirm, when the board behind the modal should
 * refresh so the user can see whether the card landed. `getKnownBots` gives
 * the board's known bots for the picker, the same list the header filter
 * uses.
 */
export function initNewCard(
  onSaved: (message: string) => void,
  onUncertain: () => void,
  getKnownBots?: () => readonly string[],
) {
  createNewCard({
    dialog: document.getElementById("new-card") as Dialog,
    openButton: document.getElementById("new-card-open") as HTMLButtonElement,
    form: document.getElementById("new-card-form") as HTMLFormElement,
    title: document.getElementById("new-card-title") as HTMLInputElement,
    bot: document.getElementById("new-card-bot") as HTMLInputElement,
    botList: document.getElementById("new-card-bot-options") as HTMLElement,
    details: document.getElementById("new-card-details") as HTMLTextAreaElement,
    doneMeans: document.getElementById("new-card-done-means") as HTMLInputElement,
    error: document.getElementById("new-card-error") as HTMLElement,
    submit: document.getElementById("new-card-submit") as HTMLButtonElement,
    cancel: document.getElementById("new-card-cancel") as HTMLButtonElement,
    close: document.getElementById("new-card-close") as HTMLButtonElement,
    onSaved,
    onUncertain,
    getKnownBots,
  });
}
