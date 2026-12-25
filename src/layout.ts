import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { COLUMNS, type ColumnSettings } from "./board";

/** The board layout held on the server, in the same field shape the client already uses. */
export type Layout = ColumnSettings;

/** GET and PUT /api/layout replies. */
export type LayoutResponse = { ok: true; layout: Layout } | { ok: false; error: string };

const KNOWN_COLUMNS = new Set<string>(COLUMNS.map((column) => column.key));

/** The first shared layout: every column in board order, nothing hidden, Blocked group closed. */
export function defaultLayout(): Layout {
  return { order: COLUMNS.map((column) => column.key), hidden: [], hiddenBots: [] };
}

function cloneLayout(layout: Layout): Layout {
  return {
    order: [...layout.order],
    hidden: [...layout.hidden],
    hiddenBots: [...layout.hiddenBots],
    ...(layout.plannedBlockedOpen === true ? { plannedBlockedOpen: true } : {}),
  };
}

/** Non-empty trimmed strings only, first place kept for repeats. */
function cleanNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (name !== "" && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Known column ids only, first place kept for repeats. */
function cleanColumns(value: unknown): string[] {
  return cleanNames(value).filter((key) => KNOWN_COLUMNS.has(key));
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A layout value cleaned for keeping: unknown column ids and repeats are dropped from the
 * order and the hidden columns, hidden bot names are kept as given (the server cannot know
 * every future bot), and only an exact plannedBlockedOpen true opens the Blocked group.
 * A non-object value, or a field of the wrong type, falls back field by field: the order
 * falls back to the full default order, the hidden lists to empty. Never throws.
 */
export function sanitizeLayout(value: unknown): Layout {
  if (!isObject(value)) return defaultLayout();
  return {
    order: Array.isArray(value.order) ? cleanColumns(value.order) : defaultLayout().order,
    hidden: Array.isArray(value.hidden) ? cleanColumns(value.hidden) : [],
    hiddenBots: Array.isArray(value.hiddenBots) ? cleanNames(value.hiddenBots) : [],
    ...(value.plannedBlockedOpen === true ? { plannedBlockedOpen: true } : {}),
  };
}

/** The layout kept at one file path, or in memory when the path is null (fixture mode). */
export interface LayoutStore {
  read: () => Promise<Layout>;
  write: (value: unknown) => Promise<Layout>;
}

/**
 * One shared layout store. Reads never throw: a missing file, damaged JSON, or wrong types
 * all read as the default layout. Writes clean the value, make the parent folder, and
 * replace the file through a sibling temp file, so a failed write never leaves half a file.
 * A null path keeps the layout in memory only, like fixture cards and uploads, so fixture
 * tests never touch the live layout file unless they name a temp path of their own.
 */
export function createLayoutStore(path: string | null): LayoutStore {
  let memory = defaultLayout();
  // Writes from two windows land one at a time, each through its own temp file, so the
  // kept file is always the last whole layout written.
  let writeChain: Promise<void> = Promise.resolve();
  let writeSeq = 0;
  return {
    async read() {
      if (path === null) return cloneLayout(memory);
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch {
        return defaultLayout();
      }
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        return defaultLayout();
      }
      return sanitizeLayout(data);
    },
    write(value) {
      const run = writeChain.then(async (): Promise<Layout> => {
        const layout = sanitizeLayout(value);
        if (path === null) {
          memory = cloneLayout(layout);
          return cloneLayout(memory);
        }
        await mkdir(dirname(path), { recursive: true });
        const temp = `${path}.tmp-${process.pid}-${++writeSeq}`;
        await writeFile(temp, `${JSON.stringify(layout, null, 2)}\n`, "utf8");
        await rename(temp, path);
        return cloneLayout(layout);
      });
      writeChain = run.then(
        () => {},
        () => {},
      );
      return run;
    },
  };
}
