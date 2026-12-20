import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { attachmentTypeForName, isStoredAttachmentPath } from "./detail";
import { CreateFailedError, parseBotHomeChatId } from "./new-card";
import { CliError, type Runner, type RunResult } from "./orca";

/**
 * Body of POST /api/items/:uid/attachments on success. `eventId` is the recorded comment's
 * event id when the CLI reply carries one (else null); `attachmentId` is the id that comment
 * will carry in item detail history (`<eventId>__0` for this upload), else null.
 */
export type AttachmentResponse =
  | {
      ok: true;
      eventId: string | null;
      attachmentId: string | null;
      filename: string;
      type: string;
      size: number;
    }
  | { ok: false; error: string };

/**
 * Largest file one upload accepts: 10 MB. Screenshots are the main case, and the Orca host
 * itself takes up to 50 MB per file; 10 MB keeps one paste comfortably inside both.
 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** The multipart form field that carries the uploaded file. */
export const ATTACHMENT_FORM_FIELD = "file";

/** A rejected upload. `status` is the HTTP status the server replies with. */
export class AttachmentValidationError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Which step of an upload storage call failed. Log-only, with a fixed error code. */
export type AttachmentStage = "lookup" | "record";

/** Fixed log codes for a storage failure. No CLI text ever reaches the log from this path. */
export type AttachmentErrorCode = "exit" | "bad_reply" | "spawn" | "timeout" | "canceled";

/** The file could not be recorded on the item. Carries only a stage and a fixed code. */
export class AttachmentFailedError extends Error {
  readonly stage: AttachmentStage;
  readonly code: AttachmentErrorCode;
  readonly exitCode?: number;

  constructor(
    message: string,
    options: { stage: AttachmentStage; code: AttachmentErrorCode; exitCode?: number },
  ) {
    super(message);
    this.stage = options.stage;
    this.code = options.code;
    this.exitCode = options.exitCode;
  }
}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Longest sanitized file name kept, in UTF-8 bytes (the host store's own cap). */
const NAME_MAX_BYTES = 200;

const EXTENSIONS_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "application/pdf": "pdf",
};

/** UTF-8 byte length of a string, for the name cap. */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Whole characters from the start of `text` that fit in `maxBytes` of UTF-8. */
function truncateUtf8(text: string, maxBytes: number): string {
  let kept = "";
  let bytes = 0;
  for (const character of text) {
    const length = utf8Bytes(character);
    if (bytes + length > maxBytes) break;
    kept += character;
    bytes += length;
  }
  return kept;
}

/**
 * A safe file name for one upload: the last path segment only (no separators either way),
 * control characters and `<>:"|?*` replaced, leading dots and trailing dots or spaces dropped.
 * An empty or unusable name (pasted clipboard files often have no real name) falls back to
 * `attachment` plus the detected type's extension when one is known.
 */
export function sanitizeFilename(rawName: string, fallbackType?: string | null): string {
  const leaf = rawName.split(/[\\/]/).findLast((part) => part.length > 0) ?? "";
  const cleaned = [...leaf]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code <= 31 || code === 127 || '<>:"|?*'.includes(char) ? "_" : char;
    })
    .join("")
    .trim();
  const visible = cleaned
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
  if (visible) {
    if (utf8Bytes(visible) <= NAME_MAX_BYTES) return visible;
    const dot = visible.lastIndexOf(".");
    const extension = dot > 0 && utf8Bytes(visible.slice(dot)) <= 16 ? visible.slice(dot) : "";
    const stem = visible.slice(0, visible.length - extension.length);
    const truncated = truncateUtf8(stem, NAME_MAX_BYTES - utf8Bytes(extension)) + extension;
    return truncated.replace(/[. ]+$/, "") || "attachment";
  }
  const extension = fallbackType ? EXTENSIONS_BY_TYPE[fallbackType] : undefined;
  return extension ? `attachment.${extension}` : "attachment";
}

/** The type a recognized signature in the bytes names, or null when none matches. */
export function sniffAttachmentType(bytes: Uint8Array): string | null {
  const starts = (prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (
    starts([0x52, 0x49, 0x46, 0x46]) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  return null;
}

/**
 * The upload's type: a recognized file signature in the bytes first, then the type the
 * browser declared for the file, then a known extension on the name, then octet-stream.
 */
export function detectAttachmentType(
  bytes: Uint8Array,
  declaredType: string | null,
  filename: string,
): string {
  const sniffed = sniffAttachmentType(bytes);
  if (sniffed) return sniffed;
  const declared = (declaredType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    declared !== "" &&
    declared !== "application/octet-stream" &&
    /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(declared)
  ) {
    return declared;
  }
  return attachmentTypeForName(filename) ?? "application/octet-stream";
}

export interface ParsedAttachment {
  /** Sanitized file name. */
  filename: string;
  /** Detected type. */
  type: string;
  /** File bytes. */
  bytes: Uint8Array;
}

/**
 * Reads the one file from an upload form. The size cap is checked on the parsed file before
 * anything is written anywhere; an over-cap file is a 413, a missing file a plain 400.
 */
export async function parseAttachmentUpload(form: FormData): Promise<ParsedAttachment> {
  const entry = form.get(ATTACHMENT_FORM_FIELD);
  if (!(entry instanceof File)) {
    throw new AttachmentValidationError("Attach a file first.", 400);
  }
  if (entry.size > MAX_ATTACHMENT_BYTES) {
    throw new AttachmentValidationError(
      "That file is too large. Attachments take up to 10 MB.",
      413,
    );
  }
  const bytes = new Uint8Array(await entry.arrayBuffer());
  const type = detectAttachmentType(bytes, entry.type || null, entry.name);
  return { filename: sanitizeFilename(entry.name, type), type, bytes };
}

/** Maps a runner failure to one fixed log code. Spawn errnos all read as "spawn". */
function codeOf(error: CliError): AttachmentErrorCode {
  if (error.code === "timeout") return "timeout";
  if (error.code === "canceled") return "canceled";
  return "spawn";
}

/**
 * Runs one storage-stage CLI call. A runner failure becomes a failure carrying only the
 * stage and a fixed code; no CLI text crosses into a log line from this path.
 */
async function runAttachCall(
  run: Runner,
  args: string[],
  stage: AttachmentStage,
  message: string,
  env?: Record<string, string>,
): Promise<RunResult> {
  try {
    return await run(args, undefined, env);
  } catch (error) {
    if (error instanceof CliError) {
      throw new AttachmentFailedError(message, { stage, code: codeOf(error) });
    }
    throw error;
  }
}

/** True when an exit-0 CLI reply is an `ok:false` envelope: a definite failure. */
function isFailureEnvelope(stdout: string): boolean {
  try {
    const data: unknown = JSON.parse(stdout);
    return isObject(data) && data.ok === false;
  } catch {
    return false;
  }
}

/**
 * This write's own comment event id from a record reply, when the reply carries one
 * explicitly: a successful envelope with an event id field (a string, or the numeric id
 * hosts report before the `e` prefix is added). Anything else yields null.
 */
function eventIdOf(stdout: string): string | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObject(data) || data.ok !== true || !isObject(data.result)) return null;
  const result = data.result;
  for (const field of ["eventId", "commentEventId", "commentId"] as const) {
    const value = result[field];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      return `e${value}`;
    }
  }
  if (
    isObject(result.comment) &&
    typeof result.comment.id === "string" &&
    result.comment.id.trim() !== ""
  ) {
    return result.comment.id;
  }
  return null;
}

/**
 * Records one file on an item as a comment attachment: looks up the owning bot's home chat,
 * then runs `orca bot item comment --id <uid> --file <path> --json` as that chat (the CLI
 * accepts item writes only from a bot's own chat, named by ORCA_AGENT_SESSION_ID). The file
 * path must be absolute; the host copies the file into its attachment store. Exit zero counts
 * as committed even when stdout cannot be parsed; only an `ok:false` envelope at exit zero is
 * a definite failure. Returns the recorded comment's event id when the reply carries one.
 */
export async function recordAttachment(
  run: Runner,
  input: { uid: string; owner: string; filePath: string },
): Promise<string | null> {
  const chats = await runAttachCall(
    run,
    ["bot", "chats", "--bot", input.owner, "--json"],
    "lookup",
    "The Orca CLI could not find the bot's home chat.",
  );
  if (chats.code !== 0) {
    throw new AttachmentFailedError("The Orca CLI could not find the bot's home chat.", {
      stage: "lookup",
      code: "exit",
      exitCode: chats.code,
    });
  }
  let sessionId: string;
  try {
    sessionId = parseBotHomeChatId(chats.stdout, input.owner);
  } catch (error) {
    if (!(error instanceof CreateFailedError)) throw error;
    throw new AttachmentFailedError("The Orca CLI could not find the bot's home chat.", {
      stage: "lookup",
      code: "bad_reply",
    });
  }
  const recorded = await runAttachCall(
    run,
    ["bot", "item", "comment", "--id", input.uid, "--file", input.filePath, "--json"],
    "record",
    "The Orca CLI could not attach the file.",
    { ORCA_AGENT_SESSION_ID: sessionId },
  );
  // A non-zero exit is a definite failure, whatever the reply says.
  if (recorded.code !== 0) {
    throw new AttachmentFailedError("The Orca CLI could not attach the file.", {
      stage: "record",
      code: "exit",
      exitCode: recorded.code,
    });
  }
  if (isFailureEnvelope(recorded.stdout)) {
    throw new AttachmentFailedError("The Orca CLI could not attach the file.", {
      stage: "record",
      code: "bad_reply",
      exitCode: 0,
    });
  }
  return eventIdOf(recorded.stdout);
}

/**
 * Writes the bytes to a unique temporary file under the sanitized name, records it on the
 * item, and always removes the temporary directory, success or failure. Returns the recorded
 * comment's event id when the CLI reply carries one, else null.
 */
export async function storeAttachment(
  run: Runner,
  input: { uid: string; owner: string; filename: string; bytes: Uint8Array },
): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "orca-board-attach-"));
  try {
    const filePath = join(dir, input.filename);
    await writeFile(filePath, input.bytes);
    return await recordAttachment(run, { uid: input.uid, owner: input.owner, filePath });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Raster image types that may display inline, by sniffed signature only. SVG never does. */
const INLINE_RASTER_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** The inline-displayable raster type the bytes sniff as, or null for everything else. */
export function inlineImageType(bytes: Uint8Array): string | null {
  const sniffed = sniffAttachmentType(bytes);
  return sniffed !== null && INLINE_RASTER_TYPES.has(sniffed) ? sniffed : null;
}

/**
 * A Content-Disposition value that cannot throw and downloads unicode names correctly:
 * an ASCII fallback filename (anything outside printable ASCII becomes `_`) plus the
 * UTF-8 `filename*` form, percent-encoded to attribute characters.
 */
export function contentDisposition(filename: string, inline: boolean): string {
  // Host metadata can carry lone surrogates, which make encodeURIComponent throw.
  // Normalize to a well-formed string first (lone surrogates become U+FFFD), then both
  // forms below are built from the same safe name.
  const name = sanitizeFilename(filename).toWellFormed();
  const ascii = [...name]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 32 || code > 126 || char === '"' || char === "\\" ? "_" : char;
    })
    .join("");
  const star = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${star}`;
}

/**
 * The host attachment store root. The host keeps committed uploads under
 * `<userData>/agent-session-attachments` (AGENT_SESSION_ATTACHMENTS_DIR_NAME in the
 * installed shared/agent-session/agent-session-attachments.js; live paths observed under
 * `~/Library/Application Support/orca/agent-session-attachments/<upload id>/<name>`).
 * ORCA_BOARD_ATTACHMENT_STORE overrides the derived root (tests point it at a stub store).
 */
export function attachmentStoreRoot(): string {
  const configured = process.env.ORCA_BOARD_ATTACHMENT_STORE;
  if (configured) return configured;
  const dir = "agent-session-attachments";
  return process.platform === "darwin"
    ? join(homedir(), "Library", "Application Support", "orca", dir)
    : join(homedir(), ".config", "orca", dir);
}

/** The real store root, cached only once a lookup succeeds; failures retry next read. */
let storeRootReal: string | null = null;

async function resolvedStoreRoot(): Promise<string | null> {
  if (storeRootReal !== null) return storeRootReal;
  try {
    storeRootReal = await realpath(attachmentStoreRoot());
    return storeRootReal;
  } catch {
    return null;
  }
}

/** The `<upload id>` segment shape of a committed store path. */
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolves a candidate attachment path to the real file to serve, or null when the
 * candidate is not a committed file inside the real store. The candidate must be an
 * absolute path with no `.` or `..` segments at all and already have the committed
 * `<store>/<upload id>/<name>` shape; its realpath must then live directly inside the
 * store root (so a symlink escaping the root, and store-named directories anywhere
 * else, never serve bytes) and name a regular file.
 */
export async function resolveStoredAttachment(candidate: string): Promise<string | null> {
  const segments = candidate.split(/[\\/]/);
  const absolute = candidate.startsWith("/") || /^[A-Za-z]:[\\/]/.test(candidate);
  if (!absolute || segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  if (!isStoredAttachmentPath(candidate)) return null;
  const root = await resolvedStoreRoot();
  if (root === null) return null;
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    return null;
  }
  if (!real.startsWith(root + sep)) return null;
  const relative = real.slice(root.length + 1).split(sep);
  if (relative.length !== 2) return null;
  const [uploadId, name] = relative as [string, string];
  if (!UPLOAD_ID.test(uploadId) || name === "" || name === ".upload.part") return null;
  try {
    if (!(await stat(real)).isFile()) return null;
  } catch {
    return null;
  }
  return real;
}
