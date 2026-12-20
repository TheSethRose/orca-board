import type { DetailAttachment, HistoryEntry } from "./detail";

/** Returns the URL when it is an absolute http or https link, otherwise null. Use for every href. */
export function safeHref(url: unknown): string | null {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export interface HistoryRow {
  id: string;
  who: string;
  at: number;
  text: string;
  isComment: boolean;
  /** Files attached to this comment, empty when the comment carries none. */
  attachments: DetailAttachment[];
}

function who(entry: HistoryEntry): string {
  if (entry.authorKind === "you") return "You";
  if (entry.authorKind === "orca") return "Orca";
  return entry.author.trim() || "Someone";
}

/** History for the details modal, newest first. Entries with the same time keep the later one first. */
export function historyRows(history: readonly HistoryEntry[]): HistoryRow[] {
  return history
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.at - a.entry.at || b.index - a.index)
    .map(({ entry }) => ({
      id: entry.id,
      who: who(entry),
      at: entry.at,
      text: entry.text,
      isComment: entry.kind === "comment",
      attachments: entry.attachments ?? [],
    }));
}
