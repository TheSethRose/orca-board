import type { PendingBoardChangeSummary, Status } from "./board";

/**
 * The server contract for asking the owning bot to move, reassign, or close a
 * card from the board. The board server never writes the item itself. It reads
 * the item fresh, checks the request, records one pending change per item, and
 * sends one wake to the owning bot. The bot applies the change with its own
 * CLI commands, and a later board load shows the result.
 *
 * Version evidence, stated once. The list payload item carries no version the
 * board can trust for a write check (a list reply may carry one, and the board
 * now passes a usable one through as `version`, but often carries none). The
 * detail reply carries the item `version` the CLI checks writes against, and
 * the answer path already writes with `--expected-version` from that read. So
 * `expectedVersion` in a board-change request is that detail version: a
 * positive whole number the client last saw for the item. The server re-reads
 * the detail fresh on every request and refuses when the client's version is
 * not the current one, when the current version cannot be read at all, when
 * the card is already in the target state, or while a different change is
 * already pending for the card. Nothing is applied silently, and a refusal
 * never wakes any bot.
 *
 * Refusals by the bot at apply time have no reply channel back to this server:
 * the wake is one-way. When the bot's write is refused (its version moved, or
 * open work blocks a close without force), the item does not reach the target.
 * A later read then shows the version advanced without the target, which
 * clears the pending record as superseded, or the record expires with the
 * version unchanged. The client renders pending, landed, superseded, and
 * expired from the pending record disappearing and the card state. This file
 * states those rules. It does not invent a reply path that does not exist.
 */

/** How long one pending board change is remembered. Ten minutes, the same memory span the save ledger and the answer wake receipts already use. */
export const BOARD_CHANGE_PENDING_TTL_MS = 10 * 60_000;

/** The marker a wake receiver looks for. It rides inside the `boardChange` object of the wake JSON (see buildBoardChangeWake). */
export const BOARD_CHANGE_MARKER = "orca-board/board-change@1";

/** Longest wait note a board change accepts. The CLI takes one note line of at most 200 characters with a move to Waiting. */
export const MAX_WAIT_NOTE_LENGTH = 200;

/** Longest cancel reason a board change accepts, the same cap as a board answer. */
export const MAX_CANCEL_REASON_LENGTH = 1_000;

/** Longest target bot name a board change accepts. Longer names name no bot. */
export const MAX_TARGET_BOT_LENGTH = 128;

/** Board status spelling to the spelling `orca bot item set --status` accepts. */
export const CLI_STATUS_BY_BOARD_STATUS: Record<Status, string> = {
  needs_you: "needs-you",
  in_progress: "in-progress",
  waiting: "waiting",
  planned: "planned",
  done: "done",
  canceled: "canceled",
};

/** The CLI `--status` spelling for one board status. */
export function cliStatusFor(status: Status): string {
  return CLI_STATUS_BY_BOARD_STATUS[status];
}

const BOARD_STATUSES: readonly Status[] = [
  "needs_you",
  "in_progress",
  "waiting",
  "planned",
  "done",
  "canceled",
];

/**
 * One board status from either spelling family: board words (`in_progress`,
 * `needs_you`, `cancelled`) and CLI words (`in-progress`, `needs-you`,
 * `canceled`) both read as the board status. Anything else is null.
 */
export function boardStatusFrom(value: unknown): Status | null {
  if (typeof value !== "string") return null;
  const word = value.trim().toLowerCase().replaceAll("-", "_");
  if (word === "cancelled") return "canceled";
  return (BOARD_STATUSES as readonly string[]).includes(word) ? (word as Status) : null;
}

/** One parsed board-change request. Exactly one of `status` and `bot` is set. */
export interface BoardChangeInput {
  /** The detail version the client last saw for the item. */
  expectedVersion: number;
  /** The requested status in board spelling, or null for a bot change. */
  status: Status | null;
  /** The requested owning bot as sent (trimmed). The server stores the canonical bot name. */
  bot: string | null;
  /** The wait note, ends trimmed. Set only with a move to Waiting. */
  note: string | null;
  /** The cancel reason, ends trimmed. Set only with a cancel. */
  reason: string | null;
}

/**
 * What a board change for one item names after the server checks it: the
 * parsed request with any target bot replaced by its stored name, plus the
 * card evidence the fresh detail read gave. The fingerprint covers exactly
 * these fields, so a retry that loses its first reply repeats the same
 * pending record and sends no second wake.
 */
export interface CanonicalBoardChange extends BoardChangeInput {
  itemId: string;
}

/** Body of POST /api/items/:uid/board-change. A pending reply never claims the change is applied. */
export type BoardChangeResponse =
  | {
      ok: true;
      state: "pending";
      pending: PendingBoardChangeSummary;
      /**
       * The current detail version at request time. The change has not been
       * applied yet. Null only on a duplicate reply whose fresh read carried
       * no version; a first acceptance always carries the checked version.
       */
      currentVersion: number | null;
      currentStatus: Status;
      currentOwner: string;
    }
  | {
      ok: false;
      error: string;
      code?: "version_conflict" | "version_unknown" | "already_in_target" | "pending_conflict";
      /** The pending record in the way, echoed for a pending conflict only. */
      pending?: PendingBoardChangeSummary;
      /** The current detail version evidence, present when the fresh read carried one. */
      currentVersion?: number | null;
      currentStatus?: Status;
      currentOwner?: string;
    };

/** A board-change request the server refuses before any read or wake. The message is a fixed sentence safe to show. */
export class BoardChangeValidationError extends Error {}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One optional text field as sent: absent, null, or blank after trimming reads as not sent. A non-text value fails. */
function optionalText(
  value: unknown,
  message: string,
): { sent: false } | { sent: true; text: string } {
  if (value === undefined || value === null) return { sent: false };
  if (typeof value !== "string") throw new BoardChangeValidationError(message);
  const text = value.trim();
  return text === "" ? { sent: false } : { sent: true, text };
}

/**
 * Reads one board-change request body. Rules, each refused with one plain
 * sentence and no wake:
 * - `expectedVersion` is required and must be a positive whole number: the
 *   detail version the client last saw.
 * - Exactly one target: a `status` (board or CLI spelling) or a `bot` name.
 *   Both or neither is refused.
 * - A move to Waiting requires `note`. A cancel requires `reason`. A note
 *   with any other target, and a reason with any other target, are refused.
 *   Text fields are trimmed at both ends and otherwise kept as typed.
 */
export function parseBoardChangeInput(value: unknown): BoardChangeInput {
  if (!isObject(value)) throw new BoardChangeValidationError("Send the change as JSON.");
  const version = value.expectedVersion;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0) {
    throw new BoardChangeValidationError("The card version is missing or not valid.");
  }

  const statusField = optionalText(value.status, "The status must be text.");
  const botField = optionalText(value.bot, "The bot must be text.");
  if (statusField.sent && botField.sent) {
    throw new BoardChangeValidationError("Send either a new status or a new bot, not both.");
  }
  if (!statusField.sent && !botField.sent) {
    throw new BoardChangeValidationError("Send a new status or a new bot.");
  }
  let status: Status | null = null;
  let bot: string | null = null;
  if (statusField.sent) {
    status = boardStatusFrom(statusField.text);
    if (status === null) throw new BoardChangeValidationError("That status is not available.");
  } else if (botField.sent) {
    if (botField.text.length > MAX_TARGET_BOT_LENGTH) {
      throw new BoardChangeValidationError("That bot name is too long.");
    }
    bot = botField.text;
  }

  const noteField = optionalText(value.note, "The wait note must be text.");
  const reasonField = optionalText(value.reason, "The cancel reason must be text.");
  let note: string | null = null;
  let reason: string | null = null;
  if (status === "waiting") {
    if (!noteField.sent) {
      throw new BoardChangeValidationError("A wait note is required to move a card to Waiting.");
    }
    if (noteField.text.length > MAX_WAIT_NOTE_LENGTH) {
      throw new BoardChangeValidationError(
        "That wait note is too long. Keep it to 200 characters.",
      );
    }
    note = noteField.text;
  } else if (noteField.sent) {
    throw new BoardChangeValidationError("A wait note only goes with a move to Waiting.");
  }
  if (status === "canceled") {
    if (!reasonField.sent) {
      throw new BoardChangeValidationError("A cancel reason is required to cancel a card.");
    }
    if (reasonField.text.length > MAX_CANCEL_REASON_LENGTH) {
      throw new BoardChangeValidationError("That cancel reason is too long.");
    }
    reason = reasonField.text;
  } else if (reasonField.sent) {
    throw new BoardChangeValidationError("A cancel reason only goes with a cancel.");
  }
  return { expectedVersion: version, status, bot, note, reason };
}

/**
 * The dedupe fingerprint for one canonical change: a hash of the item id, the
 * expected version, the target in board spelling (or the stored bot name),
 * and the note and reason. The same change sent again hashes the same, so a
 * retry after a lost reply finds the pending record it already made.
 */
export function boardChangeFingerprint(change: CanonicalBoardChange): string {
  const fields = JSON.stringify([
    change.itemId,
    change.expectedVersion,
    change.status,
    change.bot,
    change.note,
    change.reason,
  ]);
  return new Bun.CryptoHasher("sha256").update(fields).digest("hex");
}

/**
 * One pending board change, server-side only. The summary is what replies and
 * the board payload carry. The fingerprint and the request-time card time
 * stay here: the fingerprint proves a retry is the same change, and the card
 * time is only request evidence (resolution on a detail read uses the numeric
 * version, which the list payload cannot show).
 */
export interface PendingBoardChange extends PendingBoardChangeSummary {
  fingerprint: string;
}

/** The pending record as replies carry it: the summary, with no fingerprint and no server-only fields. */
export function publicPendingBoardChange(pending: PendingBoardChange): PendingBoardChangeSummary {
  return {
    itemId: pending.itemId,
    number: pending.number,
    title: pending.title,
    owner: pending.owner,
    routedTo: pending.routedTo,
    fallbackToChief: pending.fallbackToChief,
    expectedVersion: pending.expectedVersion,
    targetStatus: pending.targetStatus,
    targetBot: pending.targetBot,
    note: pending.note,
    reason: pending.reason,
    state: pending.state,
    requestedAt: pending.requestedAt,
    expiresAt: pending.expiresAt,
    woken: pending.woken,
  };
}

/** True when this pending record's memory has ended at `now`. */
export function isPendingBoardChangeExpired(pending: PendingBoardChange, now: number): boolean {
  return pending.expiresAt <= now;
}

/**
 * Whether a fresh detail read settles this pending change. Applied: the
 * version advanced past the expected one and the item sits at the target
 * status (or under the target bot). Superseded: the version advanced and the
 * item sits anywhere else, so someone else moved it first and this change no
 * longer applies as sent. Anything else (version unchanged, or no version in
 * the read) settles nothing. A bot refusal that writes nothing leaves the
 * version unchanged, so that pending record ends only by expiry.
 */
export function resolvePendingOnDetail(
  pending: PendingBoardChange,
  detail: { status: Status; owner: string; version: number | null },
): "applied" | "superseded" | null {
  if (detail.version === null || detail.version <= pending.expectedVersion) return null;
  const atTarget =
    pending.targetStatus !== null
      ? detail.status === pending.targetStatus
      : detail.owner === pending.targetBot;
  return atTarget ? "applied" : "superseded";
}

/**
 * Whether a board load settles this pending change. Applied: the item now
 * shows the target status (or target owner), and when the list reply carried
 * a version it is past the expected one. The list payload carries no version
 * on most replies, so target-visible is the board-load evidence; the numeric
 * version check happens on the detail read a new request makes. A list item
 * still at the old state settles nothing.
 */
export function resolvePendingOnItem(
  pending: PendingBoardChange,
  item: { status: Status; owner: string; version?: number },
): "applied" | null {
  const atTarget =
    pending.targetStatus !== null
      ? item.status === pending.targetStatus
      : item.owner === pending.targetBot;
  if (!atTarget) return null;
  if (item.version !== undefined && item.version <= pending.expectedVersion) return null;
  return "applied";
}

/**
 * Who a board change wakes. The owning bot from the fresh read is the
 * recipient. No bot resolves when the read named no owner, or named the human
 * owner ("You" or "unknown" as the board reads them): the wake then goes to
 * Chief, and the reply says so with `fallbackToChief`.
 */
export function boardChangeRecipient(owner: string): {
  routedTo: string;
  fallbackToChief: boolean;
} {
  if (owner.trim() === "" || owner === "unknown" || owner === "You") {
    return { routedTo: "Chief", fallbackToChief: true };
  }
  return { routedTo: owner, fallbackToChief: false };
}

/**
 * The exact CLI command the owning bot runs to apply this change, as the wake
 * states it. Status changes go through `bot item set`, which carries the
 * `--expected-version` guard the dedicated done and cancel commands lack.
 * The instruction never adds `--force`: closing over open work is the bot's
 * call to refuse, not the board's to override. Note and reason values are
 * JSON-quoted here and also carried as their own fields.
 */
export function boardChangeInstruction(pending: PendingBoardChange): string {
  if (pending.targetBot !== null) {
    return (
      `Apply with: orca bot item reassign --id ${pending.itemId} ` +
      `--to bot:${pending.targetBot} --expected-version ${pending.expectedVersion} --json.`
    );
  }
  const status = pending.targetStatus as Status;
  const extra =
    pending.note !== null
      ? ` --note ${JSON.stringify(pending.note)}`
      : pending.reason !== null
        ? ` --reason ${JSON.stringify(pending.reason)}`
        : "";
  return (
    `Apply with: orca bot item set --id ${pending.itemId} ` +
    `--status ${cliStatusFor(status)} --expected-version ${pending.expectedVersion}${extra} --json. ` +
    "Do not add --force. If the CLI refuses, leave the item unchanged."
  );
}

/**
 * The wake JSON for one accepted board change. The top level keeps the shape
 * every wake already sends (`bot`, `number`, `title`), so a receiver that
 * only reads those still wakes the right bot for the right card. The change
 * itself rides in the `boardChange` object under BOARD_CHANGE_MARKER:
 * the item id, number, and title; the current owner and who the wake went to;
 * the expected detail version; exactly one target (`targetStatus` in CLI
 * `--status` spelling, or `targetBot` as the stored bot name); the note or
 * reason verbatim when the change carries one; and the apply instruction.
 */
export function buildBoardChangeWake(pending: PendingBoardChange): Record<string, unknown> {
  return {
    bot: pending.routedTo,
    number: pending.number,
    title: pending.title,
    boardChange: {
      marker: BOARD_CHANGE_MARKER,
      itemId: pending.itemId,
      number: pending.number,
      title: pending.title,
      owner: pending.owner,
      routedTo: pending.routedTo,
      fallbackToChief: pending.fallbackToChief,
      expectedVersion: pending.expectedVersion,
      ...(pending.targetStatus !== null
        ? { targetStatus: cliStatusFor(pending.targetStatus) }
        : { targetBot: pending.targetBot }),
      ...(pending.note !== null ? { note: pending.note } : {}),
      ...(pending.reason !== null ? { reason: pending.reason } : {}),
      instruction: boardChangeInstruction(pending),
    },
  };
}
