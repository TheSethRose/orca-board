import type { NewCardResponse } from "../new-card";
import { filesOf, formatBytes, isFieldTarget, pasteAttaches, pasteHasText } from "./attachment";
import { el, icon } from "./dom";
import { CLOSE_ICON, FILE_ICON, PAPERCLIP_ICON } from "./icons";

type Dialog = HTMLElement & {
  open: boolean;
  api: { open: () => unknown; close: () => unknown };
};

/** The bot every card from this form goes to, matching the server's default when none is named. */
export const NEW_CARD_DEFAULT_BOT = "Chief";

/**
 * The server's request-body cap for one multipart save, mirrored here so staging
 * can budget against it: ten 10 MiB files plus 1 MiB of framing slack
 * (NEW_CARD_UPLOAD_MAX_BYTES in src/server.ts). Staged cost below counts each
 * file bytes plus its multipart framing, plus a reserve for the non-file fields
 * as sent, and admits a file only while the cumulative cost stays within this
 * cap, so a submitted body always fits the body the server reads. A file that
 * would pass the budget is not staged; the form names it instead.
 */
export const NEW_CARD_BODY_LIMIT_BYTES = 105_906_176;

/**
 * Bytes allowed for one multipart boundary token. The Fetch spec caps it at 70
 * characters and browsers emit fixed-length WebKit-style boundaries under that;
 * budgeting the maximum keeps the staging arithmetic an upper bound on the
 * framing any browser actually emits for a part.
 */
const BOUNDARY_ALLOWANCE_BYTES = 70;

/** The UTF-8 byte length of a string, as it lands in a serialized multipart body. */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * The byte length of one file name as emitted in a part header: the name in
 * UTF-8, with a quote or line-break character escaped to its three-byte percent
 * form, exactly as multipart serialization escapes it.
 */
function escapedFilenameBytes(name: string): number {
  let bytes = 0;
  for (const char of name) {
    bytes += char === '"' || char === "\r" || char === "\n" ? 3 : utf8Bytes(char);
  }
  return bytes;
}

/**
 * What one staged file costs the request body: its bytes, plus the framing its
 * part adds around them (boundary line, disposition header with the escaped
 * file name, content-type header with a charset-parameter allowance, the blank
 * line, and the trailing line break). The boundary is budgeted at the maximum
 * length above, so this never undercounts a real serialization.
 */
export function stagedFileCost(file: File): number {
  const delimiter = 2 + BOUNDARY_ALLOWANCE_BYTES + 2;
  const disposition = utf8Bytes('Content-Disposition: form-data; name="file"; filename="');
  const contentType = utf8Bytes(`Content-Type: ${file.type || "application/octet-stream"}`);
  const framing =
    delimiter +
    disposition +
    escapedFilenameBytes(file.name) +
    1 +
    2 +
    contentType +
    15 +
    2 +
    2 +
    2;
  return file.size + framing;
}

/** The framing one text field adds around a value of the given byte length. */
function textFieldFraming(name: string, valueBytes: number): number {
  const delimiter = 2 + BOUNDARY_ALLOWANCE_BYTES + 2;
  const header = utf8Bytes(`Content-Disposition: form-data; name="${name}"`);
  return delimiter + header + 2 + 2 + valueBytes + 2;
}

/**
 * The total framing the non-file fields add to one serialized save body, from
 * their value byte lengths: the four text fields as the submit sends them
 * (title, details, done-means, save key) plus the closing boundary line, each
 * boundary budgeted at the maximum length above.
 */
export function textFieldsFramingBytes(
  titleBytes: number,
  detailsBytes: number,
  keyBytes: number,
): number {
  const closing = 2 + BOUNDARY_ALLOWANCE_BYTES + 2 + 2;
  return (
    textFieldFraming("title", titleBytes) +
    textFieldFraming("details", detailsBytes) +
    textFieldFraming("doneMeans", 0) +
    textFieldFraming("idempotencyKey", keyBytes) +
    closing
  );
}

/** The form's elements, by their index.html ids. */
export interface NewCardElements {
  dialog: Dialog;
  openButton: HTMLButtonElement;
  form: HTMLFormElement;
  title: HTMLInputElement;
  details: HTMLTextAreaElement;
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
 * content signature (each file's name, size, and byte digest), so replacing, adding, or
 * removing a staged file after a lost reply counts as editing the draft exactly like
 * changing the text does, even when the replacement file shares the same name and size.
 */
interface SentFields {
  title: string;
  details: string;
  files: string;
}

function sameFields(a: SentFields, b: SentFields): boolean {
  return a.title === b.title && a.details === b.details && a.files === b.files;
}

/**
 * A content identity for one staged file: a SHA-256 digest of its bytes, computed
 * once when the file is staged. Name, size, and type alone cannot tell two files
 * apart, so the edited-draft check compares these digests (with name and size,
 * mirroring the server's save fingerprint) instead of metadata. Re-staging the
 * identical bytes under the same name yields the identical identity.
 */
async function contentDigest(file: File): Promise<string> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return `unread:${file.name}:${file.size}`;
  }
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const hash = await subtle.digest("SHA-256", bytes);
      return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      // Fall through to the plain byte hash below.
    }
  }
  let fnv = 0x811c9dc5;
  let djb = 5381;
  for (const byte of bytes) {
    fnv = Math.imul(fnv ^ byte, 0x01000193) >>> 0;
    djb = (Math.imul(djb, 33) ^ byte) >>> 0;
  }
  return `bytes:${fnv.toString(16)}:${djb.toString(16)}`;
}

/**
 * The staged set's identity for the sent-fields snapshot: each file's name, size,
 * and content digest, in staged order. Resolving it awaits any digest still being
 * computed, so a submit right after staging still compares contents.
 */
async function fileSignature(pending: readonly PendingFile[]): Promise<string> {
  const parts = await Promise.all(
    pending.map(async (entry) => [entry.file.name, entry.file.size, await entry.digest]),
  );
  return JSON.stringify(parts);
}

/** One file staged in the form, held locally until the card is saved. */
interface PendingFile {
  file: File;
  /** The preview object URL for an image, or null for a file row. */
  url: string | null;
  /** The file's content identity, resolving once its bytes have been hashed. */
  digest: Promise<string>;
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
 * driven in tests. The form is Title, Details, and staged attachments only:
 * every save goes to Chief (no bot is sent, so the server's default applies) with
 * an explicitly empty done-means, leaving Chief to write Done means when it
 * breaks the card down. Nothing here is stored for the next card.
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
 * item before the wake fires. The staged set is part of the sent-fields snapshot by
 * content identity (a digest of each file's bytes), so replacing a file with
 * different bytes, adding one, or removing one after a lost reply warns and saves
 * under a fresh key just like editing the text, while re-staging the identical
 * bytes retries under the same key. Staging budgets each file bytes plus its
 * multipart framing against NEW_CARD_BODY_LIMIT_BYTES, with a reserve for the
 * text fields as sent; a file that would pass the budget is not staged and is
 * named in the form instead. A retry of the unchanged draft replays the
 * server's stored outcome, file failures included, without uploading again.
 */
export function createNewCard(deps: NewCardDeps) {
  const lockable: HTMLElement[] = [deps.title, deps.details, deps.submit, deps.cancel, deps.close];
  deps.close.innerHTML = CLOSE_ICON;

  let saving = false;
  let pendingKey: string | null = null;
  /** The exact fields the pending key was first sent with, or null when no key is pending. */
  let pendingFields: SentFields | null = null;
  /** True between the edited-draft warning and the explicit confirming submit. */
  let confirmEditedSave = false;

  /**
   * Files staged in the form, in the order they were added, held locally until the card
   * is saved. Duplicates stay: picking, pasting, or dropping the same file again stages
   * another copy, exactly as attaching it again in the card details would attach it
   * again. Cancel, close, reopening, and a successful save all drop the staged set, so
   * nothing uploads for a form that never saved.
   */
  let pendingFiles: PendingFile[] = [];
  let pendingList: HTMLElement | null = null;
  let excludedList: HTMLElement | null = null;
  /**
   * Files refused at staging for the total size limit, by name and size, shown in the
   * form until the staged set is dropped. A later file in the same batch can still
   * stage when it fits; refusing one never blocks the rest.
   */
  let excludedFiles: { name: string; size: number }[] = [];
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
    if (excludedList !== null) {
      excludedList.replaceChildren(
        ...excludedFiles.map((excluded) =>
          el("p", { className: "attach-error", role: "alert" }, [
            `${excluded.name} was not added: over the total size limit.`,
          ]),
        ),
      );
    }
  }

  /**
   * What the non-file fields will add to the submitted body, reserved against the
   * body cap before any file cost: the four text fields as the submit sends them
   * (title and details at their current lengths, done-means empty, the save key
   * at its pending length or a fresh UUID length) plus the closing boundary.
   * Title and details are read live, so the reserve matches the values a submit
   * made right after staging would send.
   */
  function nonFileFramingBytes(): number {
    return textFieldsFramingBytes(
      utf8Bytes(deps.title.value.trim()),
      utf8Bytes(deps.details.value),
      pendingKey?.length ?? 36,
    );
  }

  /**
   * Stages each file in order while its cost (bytes plus multipart framing, see
   * stagedFileCost) fits the body budget left after the non-file reserve. A file
   * that would pass the budget is not staged and is named in the form instead;
   * later files in the batch can still stage when they fit. A single file over
   * the per-file limit still stages here and is refused by name at save time, as
   * a details upload is refused by its server.
   */
  function addPending(files: Iterable<File>) {
    if (saving) return;
    const reserve = nonFileFramingBytes();
    let cost = pendingFiles.reduce((sum, pending) => sum + stagedFileCost(pending.file), 0);
    for (const file of files) {
      const name = file.name || "attachment";
      const fileCost = stagedFileCost(file);
      if (cost + fileCost + reserve <= NEW_CARD_BODY_LIMIT_BYTES) {
        pendingFiles.push({ file, url: previewUrl(file), digest: contentDigest(file) });
        cost += fileCost;
        excludedFiles = excludedFiles.filter(
          (excluded) => !(excluded.name === name && excluded.size === file.size),
        );
      } else if (
        !excludedFiles.some((excluded) => excluded.name === name && excluded.size === file.size)
      ) {
        excludedFiles.push({ name, size: file.size });
      }
    }
    renderPending();
  }

  /** Drops every staged file with the form. Nothing staged ever uploads on its own. */
  function clearPendingFiles() {
    for (const pending of pendingFiles) revokePreview(pending);
    pendingFiles = [];
    excludedFiles = [];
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
    excludedList = el("div", { className: "attach-errors" });
    deps.attachRoot.append(
      el("div", { className: "attach-controls" }, [attachButton, attachInput]),
      pendingList,
      excludedList,
    );
    renderPending();

    // Paste-inside check: the event's path carries the pop-up when the paste lands
    // anywhere in it (dialog background and buttons included); a paste outside it
    // (the board behind, or the details surface) stages nothing here.
    function pasteInsideDialog(event: ClipboardEvent): boolean {
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      if (path.length > 0) return path.includes(deps.dialog);
      const target = event.target;
      return target instanceof Element && (target === deps.dialog || deps.dialog.contains(target));
    }

    // Paste stages files the same way the details attach them, scoped to this
    // pop-up: only while this dialog is open and the paste lands inside it, and
    // only when the clipboard carries files (its file list, or file items alone
    // via getAsFile). A paste into Title or Details that carries text belongs to
    // that field and pastes text as normal, even when the clipboard also carries
    // a picture. A picture-only paste (a screenshot) attaches anywhere in the
    // pop-up, field included, because the field has no text to take. Text-only
    // paste attaches nothing and prevents nothing. The decision itself is the
    // details' own.
    document.addEventListener("paste", (event) => {
      const files = filesOf(event.clipboardData);
      if (
        saving ||
        !pasteInsideDialog(event) ||
        !pasteAttaches({
          modalOpen: deps.dialog.open,
          inField: isFieldTarget(event.target),
          fileCount: files.length,
          hasText: pasteHasText(event.clipboardData),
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

  /** Drops the pending key, its sent-fields snapshot, and any edited-save confirmation. */
  function clearPendingSave() {
    pendingKey = null;
    pendingFields = null;
    confirmEditedSave = false;
  }

  deps.openButton.addEventListener("click", () => {
    showError(null);
    // Opening is a new form session: a fresh key and no staged files.
    clearPendingSave();
    clearPendingFiles();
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
    // Snapshot the staged set now, by reference: its content signature resolves
    // asynchronously, and the save sends exactly this set even if a preview is
    // removed while a digest is still being computed. The saving guard is taken
    // synchronously here, before that await, so a second submit in the meantime
    // sends nothing; the warning path below releases it again.
    saving = true;
    const stagedPending = [...pendingFiles];
    const staged = stagedPending.map((pending) => pending.file);
    const fields: SentFields = {
      title,
      details: deps.details.value,
      files: await fileSignature(stagedPending),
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
        saving = false;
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
      // No bot is sent: the server default lands the card on Chief. Done means goes as
      // an explicitly empty string, which the server stores empty (absent would keep
      // its old default text). With files staged, the save goes as multipart form data:
      // the same fields as the JSON save, plus each staged file under the attachment
      // field the upload endpoint reads, so the server creates the item, stores the
      // files on it, and only then wakes Chief. Without staged files the save is JSON.
      let init: RequestInit;
      if (staged.length) {
        const form = new FormData();
        form.append("title", fields.title);
        form.append("details", fields.details);
        form.append("doneMeans", "");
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
            doneMeans: "",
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
      deps.form.reset();
      deps.title.value = "";
      deps.details.value = "";
      deps.dialog.api.close();
      // The reply names the bot the card actually landed on, in its stored
      // spelling. That name is what the notice shows.
      const recipient =
        typeof body.bot === "string" && body.bot.trim() !== "" ? body.bot : NEW_CARD_DEFAULT_BOT;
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
}

/**
 * Wires the New card button and modal from the page's elements. `onSaved` runs
 * after a successful save, with its notice. `onUncertain` runs after a save
 * the server could not confirm, when the board behind the modal should
 * refresh so the user can see whether the card landed.
 */
export function initNewCard(onSaved: (message: string) => void, onUncertain: () => void) {
  createNewCard({
    dialog: document.getElementById("new-card") as Dialog,
    openButton: document.getElementById("new-card-open") as HTMLButtonElement,
    form: document.getElementById("new-card-form") as HTMLFormElement,
    title: document.getElementById("new-card-title") as HTMLInputElement,
    details: document.getElementById("new-card-details") as HTMLTextAreaElement,
    error: document.getElementById("new-card-error") as HTMLElement,
    submit: document.getElementById("new-card-submit") as HTMLButtonElement,
    cancel: document.getElementById("new-card-cancel") as HTMLButtonElement,
    close: document.getElementById("new-card-close") as HTMLButtonElement,
    onSaved,
    onUncertain,
    attachRoot: document.getElementById("new-card-attach") as HTMLElement,
    dropHost: (document.getElementById("new-card") as HTMLElement).querySelector(
      "ui-dialog-content",
    ) as HTMLElement,
  });
}
