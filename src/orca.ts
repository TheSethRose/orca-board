import {
  countSkipped,
  type Item,
  mergePages,
  type Page,
  parseBotList,
  parseBotWorkListPage,
  parsePage,
  parseWorkerProgress,
  readWarning,
  type WorkerProgress,
  type WorkListRead,
} from "./board";
import { type ItemDetail, ItemNotFoundError, isValidUid, parseItemDetail } from "./detail";

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Runs the Orca CLI with an argument list. Swapped for a fake in tests. */
export type Runner = (
  args: string[],
  signal?: AbortSignal,
  env?: Record<string, string>,
) => Promise<RunResult>;

/**
 * A CLI call failure. `code` is a short safe name for the kind of failure (a spawn
 * errno, "timeout", or "canceled") that can go in a log without paths or arguments.
 * `stdout` carries whatever the CLI had already written when a timeout or cancel
 * stopped the call, so a caller can recover proven output (like a write's event
 * id) without inventing any.
 */
export class CliError extends Error {
  readonly code?: string;
  readonly stdout?: string;

  constructor(message: string, code?: string, stdout?: string) {
    super(message);
    this.code = code;
    this.stdout = stdout;
  }
}

/** The spawn errno when it is a short plain token, else a fixed name. */
function spawnCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]+$/.test(code) && code.length <= 20
    ? code
    : "spawn_failed";
}

const MAX_PAGES = 50;

/** Spawns the CLI directly (no shell) and kills it after `timeoutMs` or when `signal` aborts. */
export function spawnRunner(cli: string, timeoutMs: number): Runner {
  return async (args, signal, env) => {
    if (signal?.aborted) throw new CliError("The Orca CLI read was canceled.", "canceled");
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([cli, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        ...(env ? { env: { ...process.env, ...env } } : {}),
      });
    } catch (error) {
      throw new CliError(
        `Could not start the Orca CLI (\`${cli}\`). Set ORCA_CLI to its path.`,
        spawnCode(error),
      );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    // Stdout accumulates as it arrives so a timeout can carry what was already
    // written (a completed write reply printed before the CLI stalled).
    let collected = "";
    const stop = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(
          new CliError(
            `The Orca CLI did not answer within ${timeoutMs / 1000}s.`,
            "timeout",
            collected || undefined,
          ),
        );
      }, timeoutMs);
      onAbort = () => {
        proc.kill("SIGKILL");
        reject(new CliError("The Orca CLI read was canceled.", "canceled", collected || undefined));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    // Race instead of awaiting the pipes: a grandchild can keep them open after the kill.
    const drain = async (stream: ReadableStream<Uint8Array>, onChunk: (text: string) => void) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        onChunk(text);
      }
      const rest = decoder.decode();
      if (rest) onChunk(rest);
    };
    let collectedStderr = "";
    const work = Promise.all([
      drain(proc.stdout as ReadableStream<Uint8Array>, (text) => {
        collected += text;
      }).then(() => collected),
      drain(proc.stderr as ReadableStream<Uint8Array>, (text) => {
        collectedStderr += text;
      }).then(() => collectedStderr),
      proc.exited,
    ]).then(([stdout, stderr, code]) => ({ stdout, stderr, code }));
    try {
      return await Promise.race([work, stop]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  };
}

async function call<T>(
  run: Runner,
  args: string[],
  parse: (stdout: string) => T,
  signal?: AbortSignal,
): Promise<T> {
  const { stdout, stderr, code } = await run(args, signal);
  if (code !== 0) {
    // The CLI prints its JSON error on stdout even when it exits non-zero.
    if (stdout.trim()) {
      try {
        parse(stdout);
      } catch (error) {
        if (error instanceof ItemNotFoundError) throw error;
        throw new CliError(`\`orca ${args.join(" ")}\` failed: ${(error as Error).message}`);
      }
    }
    const detail = stderr.trim().split("\n")[0] || `exit code ${code}`;
    throw new CliError(`\`orca ${args.join(" ")}\` failed: ${detail}`);
  }
  return parse(stdout);
}

interface BotRead {
  bot: string;
  pages: Page[];
  /** Why the read stopped early, or null when every page was read. */
  stopped: string | null;
}

async function fetchBotItems(run: Runner, bot: string, signal: AbortSignal): Promise<BotRead> {
  const pages: Page[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    signal.throwIfAborted();
    const args = [
      "bot",
      "item",
      "list",
      "--everyone",
      "--all",
      "--json",
      "--limit",
      "100",
      "--bot",
      bot,
    ];
    if (cursor) args.push("--cursor", cursor);
    const page = await call(run, args, parsePage, signal);
    pages.push(page);
    seen.add(cursor ?? "");
    cursor = page.nextCursor;
    if (!cursor) return { bot, pages, stopped: null };
    if (seen.has(cursor)) return { bot, pages, stopped: `${bot}: the CLI repeated a page cursor` };
    if (pages.length >= MAX_PAGES)
      return { bot, pages, stopped: `${bot}: stopped after ${MAX_PAGES} pages` };
  }
}

export interface ReadResult {
  items: Item[];
  /** Set when rows could not be read or some bot was not read to the end, so `items` is partial. */
  warning: string | null;
  /** Every bot the read listed, including bots with no items. Absent in fixture mode. */
  bots?: string[];
  /**
   * Bots whose card read stopped early or skipped unreadable rows, so a card
   * linking a worker may be missing for them. Empty when every bot was read to
   * the end. Absent in fixture mode. The board load path poisons orphan
   * coverage for these bots exactly like a failed work-list page.
   */
  partialBots?: string[];
}

/** Default budget for one whole read: the bot list plus every page of every bot. */
export const READ_DEADLINE_MS = 25_000;

/**
 * Reads every item from every bot. `--everyone` still needs `--bot`, so this lists the bots
 * first and pages through each one. Only read commands are ever run. When one call fails or the
 * whole read passes `deadlineMs`, every pending call is canceled and awaited, so no CLI process
 * outlives the read.
 */
export async function fetchAllItems(
  run: Runner,
  { deadlineMs = READ_DEADLINE_MS }: { deadlineMs?: number } = {},
): Promise<ReadResult> {
  const controller = new AbortController();
  let failure: unknown;
  const fail = (error: unknown) => {
    if (controller.signal.aborted) return;
    failure = error;
    controller.abort();
  };
  const timer = setTimeout(
    () => fail(new CliError(`The Orca CLI read did not finish within ${deadlineMs / 1000}s.`)),
    deadlineMs,
  );
  try {
    const bots = await call(run, ["bot", "list", "--json"], parseBotList, controller.signal).catch(
      (error: unknown) => {
        fail(error);
        throw failure;
      },
    );
    const settled = await Promise.allSettled(
      bots.map((bot) =>
        fetchBotItems(run, bot, controller.signal).catch((error: unknown) => {
          fail(error);
          throw error;
        }),
      ),
    );
    if (controller.signal.aborted) throw failure;
    const perBot = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
    const stopped = perBot.flatMap((read) => (read.stopped ? [read.stopped] : []));
    const pages = perBot.flatMap((read) => read.pages);
    const partialBots = perBot
      .filter((read) => read.stopped !== null || countSkipped(read.pages) > 0)
      .map((read) => read.bot);
    return {
      items: mergePages(pages),
      warning: readWarning(countSkipped(pages), stopped),
      bots,
      partialBots,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads one bot's started workers with `orca bot work list --bot <name> --json`, a read-only
 * command. This is the one work-list read per bot already being loaded for its items.
 * The reply's partial signal rides along (`WorkListRead.partial`) so a reply that
 * says more rows were not read can poison coverage like a failed page.
 */
export async function fetchBotWorkList(
  run: Runner,
  bot: string,
  signal?: AbortSignal,
): Promise<WorkListRead> {
  if (!bot.trim()) throw new CliError("That bot name is not valid.", "invalid_bot");
  return call(run, ["bot", "work", "list", "--bot", bot, "--json"], parseBotWorkListPage, signal);
}

/**
 * Reads one dispatch's progress fields with `orca orchestration worker-show --dispatch
 * <id> --json --full`, a read-only command. The id is checked before anything runs, so it
 * can never reach the CLI as a flag. Only the summary fields are read back; raw worker
 * output is never requested.
 */
export async function fetchWorkerProgress(
  run: Runner,
  dispatchId: string,
  signal?: AbortSignal,
): Promise<WorkerProgress> {
  if (!isValidUid(dispatchId))
    throw new CliError("That dispatch id is not valid.", "invalid_dispatch");
  return call(
    run,
    ["orchestration", "worker-show", "--dispatch", dispatchId, "--json", "--full"],
    parseWorkerProgress,
    signal,
  );
}

/** Default budget for one item details read. */
export const DETAIL_DEADLINE_MS = 10_000;

/**
 * Reads one item and its history with `orca bot item show --id <uid> --json`, a read-only
 * command. The uid is checked before anything runs, so it can never reach the CLI as a flag.
 */
export async function fetchItemDetail(
  run: Runner,
  uid: string,
  { deadlineMs = DETAIL_DEADLINE_MS }: { deadlineMs?: number } = {},
): Promise<ItemDetail> {
  if (!isValidUid(uid)) throw new CliError("That item id is not valid.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    return await call(
      run,
      ["bot", "item", "show", "--id", uid, "--json"],
      parseItemDetail,
      controller.signal,
    );
  } catch (error) {
    if (controller.signal.aborted) {
      throw new CliError(`The Orca CLI item read did not finish within ${deadlineMs / 1000}s.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
