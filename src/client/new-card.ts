import type { NewCardResponse } from "../new-card";
import { filesOf, formatBytes, isFieldTarget, pasteAttaches } from "./attachment";
import { el, icon } from "./dom";
import { CLOSE_ICON, FILE_ICON, PAPERCLIP_ICON } from "./icons";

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
  /**
   * The attach area mount inside the form: the Attach file button and the staged file
   * previews render here. Omitted only by callers that do not offer attaching.
   */
  attachRoot?: HTMLElement;
  /** The dialog content that takes drag-and-drop and holds the drop overlay. */
  dropHost?: HTMLElement;
}

/**
 * The fields as sent in one save body, minus the key itself. `files` is the staged set's
 * signature (each file's name, size, type, and stamp), so changing the staged files after
 * a lost reply counts as editing the draft exactly like changing the text does.
 */
interface SentFields {
  title: string;
  details: string;
  bot: string;
  doneMeans: string;
  files: string;
}

function sameFields(a: SentFields, b: SentFields): boolean {
  return (
    a.title === b.title &&
    a.details === b.details &&
    a.bot === b.bot &&
    a.doneMeans === b.doneMeans &&
    a.files === b.files
  );
}

function fileSignature(files: readonly File[]): string {
  return JSON.stringify(files.map((file) => [file.name, file.size, file.type, file.lastModified]));
}

/** One file staged in the form, held locally until the card is saved. */
interface PendingFile {
  file: File;
  /** The preview object URL for an image, or null for a file row. */
  url: string | null;
}

/** Whether the staged preview shows a thumbnail: a raster image type, as saved attachments do. */
function isPreviewImage(file: File): boolean {
  return file.type.startsWith("image/") && file.type !== "image/svg+xml";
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
 *
 * A key stays tied to the exact fields it was first sent with. If the reply
 * was lost and the draft is edited before retrying, resubmitting does not
 * silently reuse the key (the server would refuse it as a different card
 * under the same key). The form first says the previous save is unconfirmed,
 * and only an explicit second submit saves the edited draft as a new card
 * under a fresh key. Retrying the unchanged draft reuses the key as before.
 *
 * Files staged in the form ride that same keyed save: they are held locally until
 * submit, sent with it as multipart form data, and stored by the server on the new
 * item before the wake fires. The staged set is part of the sent-fields snapshot, so
 * changing it after a lost reply warns and saves under a fresh key just like editing
 * the text. A retry of the unchanged draft replays the server's stored outcome, file
 * failures included, without uploading anything again.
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
  /** The exact fields the pending key was first sent with, or null when no key is pending. */
  let pendingFields: SentFields | null = null;
  /** True between the edited-draft warning and the explicit confirming submit. */
  let confirmEditedSave = false;
  /**
   * Whether the user has typed in the done-means field since the form last seeded it.
   * Set only by user input and cleared only when the form reseeds for a fresh card,
   * never inferred from the text: text typed back to the exact default still counts
   * as edited and is never overwritten by a bot change.
   */
  let doneMeansEdited = false;

  /**
   * Files staged in the form, in the order they were added, held locally until the card
   * is saved. Duplicates stay: picking, pasting, or dropping the same file again stages
   * another copy, exactly as attaching it again in the card details would attach it
   * again. Cancel, close, reopening, and a successful save all drop the staged set, so
   * nothing uploads for a form that never saved.
   */
  let pendingFiles: PendingFile[] = [];
  let pendingList: HTMLElement | null = null;
  let dropOverlay: HTMLElement | null = null;
  let dragDepth = 0;

  function previewUrl(file: File): string | null {
    if (!isPreviewImage(file)) return null;
    try {
      return URL.createObjectURL(file);
    } catch {
      // No preview URL available: the row still shows the file name and its remove button.
      return null;
    }
  }

  function revokePreview(pending: PendingFile) {
    if (pending.url === null) return;
    try {
      URL.revokeObjectURL(pending.url);
    } catch {
      // The URL is already gone; the staged set no longer holds it either way.
    }
    pending.url = null;
  }

  /** Rebuilds the staged previews: an image thumbnail row, or a file row, per staged file. */
  function renderPending() {
    if (pendingList === null) return;
    const rows = pendingFiles.map((pending, index) => {
      const file = pending.file;
      const name = file.name || "attachment";
      const remove = el(
        "button",
        { type: "button", className: "button-secondary pending-remove" },
        ["Remove"],
      );
      remove.setAttribute("aria-label", `Remove ${name}`);
      remove.disabled = saving;
      remove.addEventListener("click", () => {
        if (saving) return;
        const [gone] = pendingFiles.splice(index, 1);
        if (gone) revokePreview(gone);
        renderPending();
      });
      const size = el("span", { className: "attachment-file-size" }, [formatBytes(file.size)]);
      if (isPreviewImage(file)) {
        const thumb = el("span", { className: "attachment-thumb" }, [
          el("img", { className: "attachment-thumb-img", src: pending.url ?? "", alt: name }),
        ]);
        return el("div", { className: "attachment-image pending-attachment" }, [
          thumb,
          el("span", { className: "attachment-image-name", title: name }, [name]),
          size,
          remove,
        ]);
      }
      const label = el("span", { className: "attachment-file" }, [
        icon(FILE_ICON, "attachment-file-icon", "sm"),
        el("span", { className: "attachment-file-name", title: name }, [name]),
        size,
      ]);
      return el("div", { className: "pending-attachment" }, [label, remove]);
    });
    pendingList.replaceChildren(...rows);
  }

  function addPending(files: Iterable<File>) {
    if (saving) return;
    for (const file of files) pendingFiles.push({ file, url: previewUrl(file) });
    renderPending();
  }

  /** Drops every staged file with the form. Nothing staged ever uploads on its own. */
  function clearPendingFiles() {
    for (const pending of pendingFiles) revokePreview(pending);
    pendingFiles = [];
    renderPending();
  }

  if (deps.attachRoot) {
    const attachInput = el("input", { type: "file", className: "attach-input", multiple: true });
    attachInput.hidden = true;
    const attachButton = el(
      "button",
      { type: "button", className: "button-secondary attach-button" },
      [icon(PAPERCLIP_ICON, "attach-icon", "sm"), "Attach file"],
    );
    attachButton.setAttribute("aria-label", "Attach file");
    attachButton.addEventListener("click", () => {
      if (!saving) attachInput.click();
    });
    attachInput.addEventListener("change", () => {
      const chosen = [...(attachInput.files ?? [])];
      attachInput.value = "";
      if (chosen.length) addPending(chosen);
    });
    lockable.push(attachButton, attachInput);
    pendingList = el("div", { className: "new-card-pending" });
    deps.attachRoot.append(
      el("div", { className: "attach-controls" }, [attachButton, attachInput]),
      pendingList,
    );
    renderPending();

    // Paste stages files the same way the details attach them: only while this dialog
    // is open, only outside a field (a paste into Title or Details belongs there), and
    // only when the clipboard carries files. The decision itself is the details' own.
    document.addEventListener("paste", (event) => {
      const files = filesOf(event.clipboardData);
      if (
        saving ||
        !pasteAttaches({
          modalOpen: deps.dialog.open,
          inField: isFieldTarget(event.target),
          fileCount: files.length,
        })
      ) {
        return;
      }
      event.preventDefault();
      addPending(files);
    });

    // Drag and drop stage files on the dialog content, with the same overlay and
    // wording as the details. Drops elsewhere only stop the browser navigating.
    const dropHost = deps.dropHost ?? deps.dialog;
    dropOverlay = el("div", { className: "drop-overlay", hidden: true }, ["Drop files to attach"]);
    dropHost.append(dropOverlay);
    const hasFiles = (event: DragEvent): boolean =>
      [...(event.dataTransfer?.types ?? [])].includes("Files");
    const hideOverlay = () => {
      dragDepth = 0;
      if (dropOverlay) dropOverlay.hidden = true;
    };
    dropHost.addEventListener("dragenter", (event) => {
      if (!deps.dialog.open || saving || !hasFiles(event)) return;
      event.preventDefault();
      dragDepth++;
      if (dropOverlay) dropOverlay.hidden = false;
    });
    dropHost.addEventListener("dragover", (event) => {
      if (!deps.dialog.open || saving || !hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      if (dropOverlay) dropOverlay.hidden = false;
    });
    dropHost.addEventListener("dragleave", () => {
      if (!deps.dialog.open) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 && dropOverlay) dropOverlay.hidden = true;
    });
    dropHost.addEventListener("drop", (event) => {
      if (!deps.dialog.open) return;
      event.preventDefault();
      hideOverlay();
      const files = filesOf(event.dataTransfer);
      if (files.length && !saving) addPending(files);
    });
    deps.dialog.addEventListener("dragover", (event) => {
      if (deps.dialog.open && hasFiles(event)) event.preventDefault();
    });
    deps.dialog.addEventListener("drop", (event) => {
      if (!deps.dialog.open) return;
      event.preventDefault();
      hideOverlay();
    });
  }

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
    doneMeansEdited = false;
    deps.doneMeans.value = NEW_CARD_CHIEF_DONE_MEANS;
  }

  /** Drops the pending key, its sent-fields snapshot, and any edited-save confirmation. */
  function clearPendingSave() {
    pendingKey = null;
    pendingFields = null;
    confirmEditedSave = false;
  }

  /**
   * Follows the bot with fresh default done-means wording, but only while the
   * user has not typed in the field since it was seeded. Edited or cleared text
   * belongs to the user and is never overwritten, even when the edited text
   * happens to read exactly like a default.
   */
  function followBotWithDoneMeans(commit: boolean) {
    if (doneMeansEdited) return;
    if (!commit && canonicalBot(deps.bot.value) === null && deps.bot.value.trim() !== "") return;
    deps.doneMeans.value = defaultDoneMeans(deps.bot.value);
  }

  deps.doneMeans.addEventListener("input", () => {
    doneMeansEdited = true;
  });
  deps.bot.addEventListener("input", () => followBotWithDoneMeans(false));
  deps.bot.addEventListener("change", () => followBotWithDoneMeans(true));

  deps.openButton.addEventListener("click", () => {
    showError(null);
    // Opening is a new form session: a fresh key, the defaults again, and no staged files.
    clearPendingSave();
    clearPendingFiles();
    refreshBotOptions();
    resetBotAndDoneMeans();
    if (!deps.dialog.open) deps.dialog.api.open();
  });

  deps.cancel.addEventListener("click", () => {
    if (!saving) {
      clearPendingSave();
      clearPendingFiles();
      deps.dialog.api.close();
    }
  });

  deps.close.addEventListener("click", (event) => {
    if (saving) {
      event.preventDefault();
      event.stopPropagation();
    } else {
      clearPendingSave();
      clearPendingFiles();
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
    const staged = pendingFiles.map((pending) => pending.file);
    const fields: SentFields = {
      title,
      details: deps.details.value,
      bot: deps.bot.value.trim(),
      doneMeans: deps.doneMeans.value,
      files: fileSignature(staged),
    };
    if (pendingKey !== null && pendingFields !== null && !sameFields(fields, pendingFields)) {
      // The draft changed after a save whose reply was lost. Sending it under
      // the old key would be refused as a different card under the same key,
      // so the first submit only warns; an explicit second submit saves this
      // edited draft as a new card under a fresh key.
      if (!confirmEditedSave) {
        confirmEditedSave = true;
        showError(
          "The previous save could not be confirmed, so that card may already be on the board. " +
            "Check the board before saving a changed copy. " +
            "Save again to save this edited draft as a new card.",
        );
        return;
      }
      pendingKey = deps.makeKey?.() ?? makeSaveKey();
      pendingFields = fields;
      confirmEditedSave = false;
    } else {
      confirmEditedSave = false;
      if (pendingKey === null) {
        pendingKey = deps.makeKey?.() ?? makeSaveKey();
        pendingFields = fields;
      }
    }
    const idempotencyKey = pendingKey;
    saving = true;
    setLocked(true);
    deps.submit.textContent = "Saving…";
    showError(null);
    try {
      // With files staged, the save goes as multipart form data: the same fields as the
      // JSON save, plus each staged file under the attachment field the upload endpoint
      // reads. The server creates the item, stores the files on it, and only then wakes
      // the bot. Without staged files the save is the JSON body it has always been.
      let init: RequestInit;
      if (staged.length) {
        const form = new FormData();
        form.append("title", fields.title);
        form.append("details", fields.details);
        form.append("bot", fields.bot);
        form.append("doneMeans", fields.doneMeans);
        form.append("idempotencyKey", idempotencyKey);
        for (const file of staged) form.append("file", file);
        init = { method: "POST", body: form, cache: "no-store" };
      } else {
        init = {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: fields.title,
            details: fields.details,
            bot: fields.bot,
            doneMeans: fields.doneMeans,
            idempotencyKey,
          }),
          cache: "no-store",
        };
      }
      const response = deps.fetchFn
        ? await deps.fetchFn("/api/items", init)
        : await fetch("/api/items", init);
      const body = (await response.json().catch(() => null)) as NewCardResponse | null;
      if (!body?.ok) {
        // A definite refusal is not remembered by the server, so the corrected
        // or next save gets a fresh key instead of reusing this one. A 409 means
        // this key already saved a different card: show the refusal once, refresh
        // the board behind the form, and never retry it on its own.
        if (response.status === 400 || response.status === 409) clearPendingSave();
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
      clearPendingSave();
      clearPendingFiles();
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
      let message = body.woken
        ? `Saved for ${recipient}. ${recipient} has been woken.`
        : `Saved for ${recipient}. ${recipient} will pick it up at the next sweep.`;
      const failures = body.attachments?.failures ?? [];
      if (failures.length) {
        // The card saved and the wake still fired once, with whatever files did attach;
        // the notice names each file that failed, in the details' own wording.
        const named = failures
          .map((failure) => `Couldn’t attach ${failure.filename}: ${failure.error}`)
          .join(" ");
        message +=
          ` ${named} The card was still saved, and ${recipient}` +
          (body.woken
            ? " was woken once with the files that did attach."
            : " will pick it up at the next sweep with the files that did attach.");
      }
      deps.onSaved(message);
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
    attachRoot: document.getElementById("new-card-attach") as HTMLElement,
    dropHost: (document.getElementById("new-card") as HTMLElement).querySelector(
      "ui-dialog-content",
    ) as HTMLElement,
  });
}
