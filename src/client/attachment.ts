import type { AttachmentResponse } from "../attachment";
import type { DetailAttachment } from "../detail";
import { el, icon } from "./dom";
import { CLOSE_ICON, FILE_ICON, PAPERCLIP_ICON } from "./icons";

/**
 * The multipart form field the upload endpoint reads. Mirrors ATTACHMENT_FORM_FIELD in
 * src/attachment.ts, which the browser bundle cannot import (it reads files with Node).
 */
const FORM_FIELD = "file";

export interface PasteDecisionInput {
  /** Whether the detail modal is open. */
  modalOpen: boolean;
  /** Whether the paste target is a text field, textarea, select, or contenteditable. */
  inField: boolean;
  /** How many files the clipboard carries. */
  fileCount: number;
  /**
   * Whether the clipboard carries text a field paste would insert. Omitted keeps the
   * field guard absolute, which is the details attach rule. The New card form passes
   * it always: a text-carrying paste in a field belongs to the field (text pastes as
   * normal even when a picture rides along), while a picture-only paste attaches
   * even from a field, because the field has no text to take.
   */
  hasText?: boolean;
}

/**
 * Whether a paste attaches files to the open card: only while the modal is open, only
 * when the clipboard actually carries files, and only when the paste does not belong
 * to a field (the answer text box included) — except that a picture-only paste (no
 * text for a field to take) still attaches from a field when `hasText` says so.
 */
export function pasteAttaches(input: PasteDecisionInput): boolean {
  return input.modalOpen && input.fileCount > 0 && !(input.inField && input.hasText !== false);
}

/** True when an event target is, or sits inside, a field a paste belongs to. */
export function isFieldTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select")) return true;
  const editable = target.closest("[contenteditable]");
  return editable !== null && (editable as HTMLElement).isContentEditable;
}

interface FileSource {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<{ kind?: string; getAsFile?: () => File | null }> | null;
  types?: ArrayLike<string> | null;
  getData?: (format: string) => string;
}

/**
 * Whether a clipboard payload carries text a field paste would insert. The text
 * itself decides when the payload can give it (a screenshot clipboard reports no
 * text, a copied file reports its path); the format list is the fallback for
 * payloads that cannot be read. Unreadable text counts as no text.
 */
export function pasteHasText(data: FileSource | null | undefined): boolean {
  if (!data) return false;
  if (typeof data.getData === "function") {
    try {
      return data.getData("text/plain").length > 0;
    } catch {
      return false;
    }
  }
  if (data.types) {
    for (const type of Array.from(data.types)) {
      if (type === "text/plain") return true;
    }
  }
  return false;
}

/** The files a clipboard or drop payload carries, preferring its file list over its items. */
export function filesOf(data: FileSource | null | undefined): File[] {
  if (!data) return [];
  if (data.files && data.files.length > 0) return Array.from(data.files);
  const files: File[] = [];
  if (data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile?.();
      if (file) files.push(file);
    }
  }
  return files;
}

/** The read endpoint URL for one attachment of one item. */
export function attachmentUrl(uid: string, attachmentId: string): string {
  return `/api/items/${encodeURIComponent(uid)}/attachments/${encodeURIComponent(attachmentId)}`;
}

/** A plain size in words: `512 B`, `1.5 KB`, `3 MB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = units[0] as string;
  for (let i = 1; i < units.length && value >= 1024; i++) {
    value /= 1024;
    unit = units[i] as string;
  }
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} ${unit}`;
}

export interface AttachmentView {
  id: string;
  kind: "image" | "file";
  name: string;
  href: string;
  type: string | null;
  bytes: number | null;
  sizeLabel: string | null;
}

/** Display data for one attachment: its read-endpoint link and size words, when known. */
export function attachmentView(uid: string, attachment: DetailAttachment): AttachmentView {
  return {
    id: attachment.id,
    kind: attachment.kind,
    name: attachment.name,
    href: attachmentUrl(uid, attachment.id),
    type: attachment.type,
    bytes: attachment.bytes,
    sizeLabel: attachment.bytes === null ? null : formatBytes(attachment.bytes),
  };
}

export type AttachOneResult =
  { ok: true; filename: string } | { ok: false; filename: string; error: string };

/** Posts one file to the item's attachments endpoint as form data. */
export async function uploadOne(
  fetchFn: typeof fetch,
  uid: string,
  file: File,
): Promise<AttachOneResult> {
  const form = new FormData();
  form.append(FORM_FIELD, file);
  try {
    const response = await fetchFn(`/api/items/${encodeURIComponent(uid)}/attachments`, {
      method: "POST",
      body: form,
      cache: "no-store",
    });
    const parsed = (await response.json().catch(() => null)) as AttachmentResponse | null;
    if (parsed?.ok === true) return { ok: true, filename: parsed.filename };
    if (parsed && !parsed.ok && typeof parsed.error === "string" && parsed.error) {
      return { ok: false, filename: file.name, error: parsed.error };
    }
    return {
      ok: false,
      filename: file.name,
      error: `The board server answered ${response.status}. The file was not attached.`,
    };
  } catch {
    return {
      ok: false,
      filename: file.name,
      error: "The board server is not reachable. The file was not attached.",
    };
  }
}

export interface AttachBatchResult {
  saved: number;
  failures: { filename: string; error: string }[];
}

/** Attaches files one at a time, in order. A failure on one file never stops the rest. */
export async function attachFilesInOrder(
  fetchFn: typeof fetch,
  uid: string,
  files: Iterable<File>,
): Promise<AttachBatchResult> {
  let saved = 0;
  const failures: AttachBatchResult["failures"] = [];
  for (const file of files) {
    const result = await uploadOne(fetchFn, uid, file);
    if (result.ok) saved++;
    else failures.push({ filename: result.filename, error: result.error });
  }
  return { saved, failures };
}

/**
 * The uid paste or drop may attach to right now: the controls' item only while it is
 * still the open one. A switch clears the binding, so input landing mid-switch attaches
 * nowhere instead of writing to the previous card.
 */
export function dispatchTargetUid(
  currentUid: string | null,
  controlsUid: string | null,
): string | null {
  return currentUid !== null && controlsUid !== null && currentUid === controlsUid
    ? controlsUid
    : null;
}

export interface AttachBatchOptions {
  fetchFn: typeof fetch;
  itemId: string;
  files: Iterable<File>;
  /** False once the open detail has switched away from this batch's item. */
  isCurrent: () => boolean;
  onSaved: () => void;
  onFailures: (failures: AttachBatchResult["failures"]) => void;
}

/**
 * Runs one attach batch, then reports to its callbacks only if the batch's item is still
 * the open one. A completion arriving after a switch is stale: it renders nothing and
 * refreshes nothing, so the new card never shows the old card's result.
 */
export async function runAttachBatch(options: AttachBatchOptions): Promise<"done" | "stale"> {
  const result = await attachFilesInOrder(options.fetchFn, options.itemId, options.files);
  if (!options.isCurrent()) return "stale";
  if (result.failures.length) options.onFailures(result.failures);
  if (result.saved > 0) options.onSaved();
  return "done";
}

export interface AttachControls {
  root: HTMLElement;
  /** The item these controls attach to, captured when they were rendered. */
  itemId: string;
  /** Attaches one batch in order. While a batch runs, later calls do nothing. */
  attach: (files: Iterable<File>) => Promise<void>;
  isBusy: () => boolean;
  /**
   * Detaches these controls: the detail calls it when they are replaced or cleared, after
   * which their picker and attach calls start nothing. Identity, not just the item id, so
   * a stale input firing after a switch away and back (fresh controls, same item) is inert.
   */
  detach: () => void;
}

/**
 * The Attach file controls for the open detail: a labelled button with a paperclip icon,
 * a hidden multiple file input, and one plain error line per failed file. While a batch
 * is attaching the controls are disabled; a saved batch calls `onAttached` so the detail
 * can refresh its history in place (typed answer drafts stay put).
 */
export function renderAttachControls(options: {
  itemId: string;
  onAttached: () => void;
  /** False once the open detail has switched away from this item; defaults to always current. */
  isCurrent?: () => boolean;
}): AttachControls {
  const { itemId, onAttached } = options;
  const errors = el("div", { className: "attach-errors" });
  const input = el("input", { type: "file", className: "attach-input", multiple: true });
  input.hidden = true;
  const button = el("button", { type: "button", className: "button-secondary attach-button" }, [
    icon(PAPERCLIP_ICON, "attach-icon", "sm"),
    "Attach file",
  ]);
  button.setAttribute("aria-label", "Attach file");
  const root = el("div", { className: "attach-controls" }, [button, input, errors]);
  let busy = false;
  let detached = false;

  function setBusy(next: boolean) {
    busy = next;
    button.disabled = next;
    input.disabled = next;
    if (next) root.setAttribute("aria-busy", "true");
    else root.removeAttribute("aria-busy");
  }

  button.addEventListener("click", () => {
    if (!busy && !detached) input.click();
  });
  input.addEventListener("change", () => {
    const chosen = [...(input.files ?? [])];
    input.value = "";
    // A change from detached (superseded) controls posts nothing: the live-controls
    // check runs before any request, not just before reporting the result.
    if (detached || !chosen.length) return;
    void attach(chosen);
  });

  async function attach(files: Iterable<File>) {
    if (busy || detached) return;
    const batch = [...files];
    if (!batch.length) return;
    setBusy(true);
    errors.replaceChildren();
    await runAttachBatch({
      fetchFn: fetch,
      itemId,
      files: batch,
      isCurrent: () => options.isCurrent?.() ?? true,
      onSaved: () => onAttached(),
      onFailures: (failures) => {
        for (const failure of failures) {
          errors.append(
            el("p", { className: "attach-error", role: "alert" }, [
              `Couldn’t attach ${failure.filename}: ${failure.error}`,
            ]),
          );
        }
      },
    });
    setBusy(false);
  }

  return {
    root,
    itemId,
    attach,
    isBusy: () => busy,
    detach: () => {
      detached = true;
    },
  };
}

/** Full-size image view: an overlay dialog; Escape or the close button returns focus. */
export function openImageView(src: string, name: string, trigger: HTMLElement) {
  document.querySelector(".image-view")?.remove();
  const closeButton = el(
    "button",
    { type: "button", className: "button-secondary image-view-close", ariaLabel: "Close" },
    [icon(CLOSE_ICON, "image-view-close-icon", "sm")],
  );
  const image = el("img", { className: "image-view-img", src, alt: name });
  const overlay = el("div", { className: "image-view", role: "dialog", ariaLabel: name }, [
    image,
    closeButton,
  ]);

  function dismiss() {
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
    if (trigger.isConnected) trigger.focus();
  }
  function onKey(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    dismiss();
  }
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) dismiss();
  });
  closeButton.addEventListener("click", dismiss);
  document.addEventListener("keydown", onKey, true);
  // Inside the dialog when the thumbnail lives there: the dialog paints in the top
  // layer, so an overlay on <body> would render behind it.
  const host = trigger.closest('[data-slot="dialog-content"]') ?? document.body;
  host.append(overlay);
  closeButton.focus();
}

/**
 * One history comment's attachments, as escaped text and safe attributes only: images as
 * thumbnails sourced from the read endpoint with the file name as visible text beside the
 * thumbnail (and as its alt text), other files as a download row with the file name and
 * its size when known. Names are text nodes only, never markup.
 */
export function renderAttachments(
  uid: string,
  attachments: readonly DetailAttachment[],
): HTMLElement {
  const container = el("div", { className: "event-attachments" });
  for (const attachment of attachments) {
    const view = attachmentView(uid, attachment);
    if (view.kind === "image") {
      const thumb = el("button", { type: "button", className: "attachment-thumb" }, [
        el("img", { className: "attachment-thumb-img", src: view.href, alt: view.name }),
      ]);
      thumb.setAttribute("aria-label", `View ${view.name} full size`);
      thumb.addEventListener("click", () => openImageView(view.href, view.name, thumb));
      const name = el("span", { className: "attachment-image-name", title: view.name }, [
        view.name,
      ]);
      container.append(el("div", { className: "attachment-image" }, [thumb, name]));
    } else {
      const row = el("a", { className: "attachment-file", href: view.href }, [
        icon(FILE_ICON, "attachment-file-icon", "sm"),
        el("span", { className: "attachment-file-name", title: view.name }, [view.name]),
      ]);
      row.setAttribute("download", view.name);
      if (view.sizeLabel !== null) {
        row.append(el("span", { className: "attachment-file-size" }, [view.sizeLabel]));
      }
      container.append(row);
    }
  }
  return container;
}
