import { type Item, mergePages, type Page, parseBotList, parsePage } from "./board";

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Runs the Orca CLI with an argument list. Swapped for a fake in tests. */
export type Runner = (args: string[]) => Promise<RunResult>;

export class CliError extends Error {}

const MAX_PAGES = 50;

/** Spawns the CLI directly (no shell) and kills it after `timeoutMs`. */
export function spawnRunner(cli: string, timeoutMs: number): Runner {
  return async (args) => {
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([cli, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    } catch {
      throw new CliError(`Could not start the Orca CLI (\`${cli}\`). Set ORCA_CLI to its path.`);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new CliError(`The Orca CLI did not answer within ${timeoutMs / 1000}s.`));
      }, timeoutMs);
    });
    // Race instead of awaiting the pipes: a grandchild can keep them open after the kill.
    const work = Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]).then(([stdout, stderr, code]) => ({ stdout, stderr, code }));
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}

async function call<T>(run: Runner, args: string[], parse: (stdout: string) => T): Promise<T> {
  const { stdout, stderr, code } = await run(args);
  if (code !== 0) {
    // The CLI prints its JSON error on stdout even when it exits non-zero.
    try {
      parse(stdout);
    } catch (error) {
      throw new CliError(`\`orca ${args.join(" ")}\` failed: ${(error as Error).message}`);
    }
    const detail = stderr.trim().split("\n")[0] || `exit code ${code}`;
    throw new CliError(`\`orca ${args.join(" ")}\` failed: ${detail}`);
  }
  return parse(stdout);
}

async function fetchBotItems(run: Runner, bot: string): Promise<Page[]> {
  const pages: Page[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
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
    const page = await call(run, args, parsePage);
    pages.push(page);
    seen.add(cursor ?? "");
    cursor = page.nextCursor;
  } while (cursor && !seen.has(cursor) && pages.length < MAX_PAGES);
  return pages;
}

/**
 * Reads every item from every bot. `--everyone` still needs `--bot`, so this lists the bots
 * first and pages through each one. Only read commands are ever run.
 */
export async function fetchAllItems(run: Runner): Promise<Item[]> {
  const bots = await call(run, ["bot", "list", "--json"], parseBotList);
  const perBot = await Promise.all(bots.map((bot) => fetchBotItems(run, bot)));
  return mergePages(perBot.flat());
}
