import { countSkipped, mergePages, ParseError, parsePage, readWarning } from "./board";
import type { ReadResult } from "./orca";

/** Anchor for the fixture's timestamps: the newest change in the file reads as this long ago. */
const NEWEST_AGE_MS = 4 * 60_000;

/**
 * Snooze deadlines already fixed by an earlier load in this server run, keyed by item id
 * and the raw return time in the fixture. The first load shifts a deadline like every
 * other time; later loads reuse that fixed time, so an unchanged fixture snooze really
 * expires as time passes instead of staying the same distance away on every refresh.
 * A restart recomputes them. A changed raw time is a new deadline and fixes on its load.
 */
const fixedSnoozeDeadlines = new Map<string, number>();

function stableSnoozedUntil(item: { id: string; snoozedUntil: number | null }, shift: number) {
  if (item.snoozedUntil === null) return null;
  const key = `${item.id}:${item.snoozedUntil}`;
  const fixed = fixedSnoozeDeadlines.get(key);
  if (fixed !== undefined) return fixed;
  const deadline = item.snoozedUntil + shift;
  fixedSnoozeDeadlines.set(key, deadline);
  return deadline;
}

/** The generated long-history fixture item. Its list entry is the `itm_hist51` row in fixtures/items.json. */
export const LONG_HISTORY_ITEM_ID = "itm_hist51";

/** How many events the generated long-history fixture item carries. */
export const LONG_HISTORY_EVENT_COUNT = 51;

/**
 * The long-history item's newest event time in raw fixture times. The matching list entry in
 * fixtures/items.json carries this same time as its last activity, so the usual fixture
 * shifting aligns the card and the detail. Events step back from it by one minute each.
 */
const LONG_HISTORY_LAST_AT = 1_799_999_900_000;
const LONG_HISTORY_STEP_MS = 60_000;

/**
 * Builds the long-history fixture item as a plain `orca bot item show --json` reply, in code
 * rather than as a hand-written JSON blob. Event ids are `hist-1` to `hist-51`, oldest first,
 * one minute apart, ending at LONG_HISTORY_LAST_AT. The first comment (`hist-2`) carries one
 * structured image and one `@path` file reference, in the same forms the detail parser reads
 * for real items. Ending times at a fixed raw time means every time shifts with the rest of
 * the fixture data and the spacing and order survive.
 */
export function longHistoryDetailReply(): unknown {
  const firstAt = LONG_HISTORY_LAST_AT - (LONG_HISTORY_EVENT_COUNT - 1) * LONG_HISTORY_STEP_MS;
  const bot = { kind: "bot", botId: "bot_atlas", chatId: "fake-chat-1" };
  const events = Array.from({ length: LONG_HISTORY_EVENT_COUNT }, (_, index) => {
    const n = index + 1;
    const at = firstAt + index * LONG_HISTORY_STEP_MS;
    if (n === 1) {
      return {
        id: `hist-${n}`,
        kind: "made",
        actor: { kind: "owner" },
        data: { title: "Item with a long history", status: "in_progress" },
        at,
      };
    }
    if (n === 2) {
      return {
        id: `hist-${n}`,
        kind: "commented",
        actor: bot,
        data: {
          text:
            "Notes from the first pass.\n\n" +
            "@/Users/fixture/Library/Application Support/orca/agent-session-attachments/" +
            "33333333-4444-4555-8666-777777777777/early-notes.txt",
          images: [
            {
              path:
                "/Users/fixture/Library/Application Support/orca/agent-session-attachments/" +
                "44444444-5555-4666-8777-888888888888/early-screenshot.png",
              name: "early-screenshot.png",
              bytes: 1234,
            },
          ],
        },
        at,
      };
    }
    return {
      id: `hist-${n}`,
      kind: "commented",
      actor: bot,
      data: { text: `History note ${n}.` },
      at,
    };
  });
  return {
    ok: true,
    result: {
      item: {
        uid: LONG_HISTORY_ITEM_ID,
        number: 951,
        owner: { botId: "bot_atlas", name: "atlas" },
        assignee: { kind: "bot", botId: "bot_atlas", name: "atlas" },
        title: "Item with a long history",
        description: "Fifty-one events. The oldest comment carries the early file.",
        doneMeans: "Every event loads, down to the first comment and its file.",
        status: "in_progress",
        links: [],
        lastActivityAt: LONG_HISTORY_LAST_AT,
        createdAt: firstAt,
        updatedAt: LONG_HISTORY_LAST_AT,
        closedAt: null,
      },
      events,
    },
  };
}

/**
 * Reads a fixture file: a JSON array of `orca bot item list --json` pages. Times shift so the
 * newest change is a few minutes before `now`, which keeps the 24-hour Done window meaningful.
 * Snooze return times are the exception: each one fixes on its first load (see above).
 */
export function readFixture(text: string, now: number): ReadResult {
  let pages: unknown;
  try {
    pages = JSON.parse(text);
  } catch {
    throw new ParseError("The fixture file is not JSON.");
  }
  if (!Array.isArray(pages)) throw new ParseError("The fixture must be an array of CLI pages.");
  const parsed = pages.map((page) => parsePage(JSON.stringify(page)));
  const items = mergePages(parsed);
  const newest = Math.max(0, ...items.map((item) => item.changedAt));
  const shift = now - NEWEST_AGE_MS - newest;
  const shiftTime = (at: number | null) => (at === null ? null : at + shift);
  return {
    items: items.map((item) => ({
      ...item,
      changedAt: item.changedAt + shift,
      // Genuine activity shifts with the card like every other time; null (or a
      // shape built without a load) stays as it was, so no evidence is invented.
      lastActivityAt: item.lastActivityAt ? item.lastActivityAt + shift : item.lastActivityAt,
      // 0 means the fixture carried no creation time; shifting it would invent one.
      createdAt: item.createdAt === 0 ? 0 : item.createdAt + shift,
      closedAt: item.closedAt === null ? null : item.closedAt + shift,
      snoozedUntil: stableSnoozedUntil(item, shift),
      wait:
        item.wait === null
          ? null
          : {
              ...item.wait,
              startedAt: item.wait.startedAt === null ? null : item.wait.startedAt + shift,
              automations: item.wait.automations.map((automation) => ({
                ...automation,
                wakesAt: automation.wakesAt === null ? null : automation.wakesAt + shift,
              })),
            },
      workers:
        item.workers?.map((worker) => ({
          ...worker,
          startedAt: shiftTime(worker.startedAt),
          settledAt: shiftTime(worker.settledAt),
          noteAt: shiftTime(worker.noteAt),
        })) ?? null,
    })),
    warning: readWarning(countSkipped(parsed)),
  };
}
