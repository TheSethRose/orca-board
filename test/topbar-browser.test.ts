import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Browser fixture check for the header badges (item 76 fix round): the real
// board in a real browser, fixture data only, asserting each count badge
// leaves the layout at zero and renders above zero. Skipped when no Chrome
// or Chromium binary is available, so headless CI without one stays green.
//
// Limits, stated plainly: fixture mode never lands an orphan report, so the
// Workers badge reads checking ("…") in the browser at every count. Its
// known-zero hiding and found-above-zero states are covered by the
// fake-element unit tests in orphans-ui.test.ts and topbar-header.test.ts.
// The positive run uses a derived copy of the shipped fixture in a temp
// folder, with one added planned card whose last activity is eight days
// before the fixture's newest time. The shipped fixtures are not changed.
// The zero run uses a one-card fixture written to a temp folder: no Needs
// you items, nothing stale, and no messages.

const CHROME_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];
const chromePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));

const repoRoot = join(import.meta.dir, "..");

interface BadgeState {
  text: string;
  hidden: boolean;
  rendered: boolean;
  width: number;
  height: number;
}

async function waitForServer(port: number, proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null)
      throw new Error(`fixture server exited early with ${proc.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.ok) return;
    } catch {
      // Not up yet.
    }
    await Bun.sleep(200);
  }
  throw new Error(`fixture server on ${port} never answered`);
}

function startServer(port: number, fixture: string) {
  return Bun.spawn([process.execPath, "src/server.ts"], {
    cwd: repoRoot,
    env: { ...process.env, PORT: String(port), ORCA_BOARD_FIXTURE: fixture },
    stdout: "ignore",
    stderr: "ignore",
  });
}

async function badgeStates(page: {
  evaluate: <T>(expression: string) => Promise<T>;
}): Promise<Record<string, BadgeState>> {
  return page.evaluate(`(() => {
    const state = (id) => {
      const el = document.getElementById(id);
      const rect = el ? el.getBoundingClientRect() : null;
      return {
        text: el ? el.textContent.trim() : "",
        hidden: el ? el.hidden : true,
        rendered: el ? el.getClientRects().length > 0 : false,
        width: rect ? rect.width : 0,
        height: rect ? rect.height : 0,
      };
    };
    return {
      decisions: state("decisions-count"),
      stale: state("stale-count"),
      orphans: state("orphans-count"),
      messages: state("messages-count"),
    };
  })()`);
}

describe("header badges in a real browser", () => {
  test.skipIf(!chromePath)(
    "badges render above zero on the fixture board and leave the layout at zero",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "topbar-browser-"));
      const servers: ReturnType<typeof Bun.spawn>[] = [];
      let chrome: ReturnType<typeof Bun.spawn> | undefined;
      try {
        const items = JSON.parse(
          await Bun.file(join(repoRoot, "fixtures/items.json")).text(),
        ) as Array<Record<string, unknown>>;
        const firstPage = items[0] as { result: { items: Array<Record<string, unknown>> } };

        // Positive fixture: a derived copy of the shipped fixture with one
        // added planned card. The copy reuses the shipped clean planned
        // shape (no links, no wait, no question, no snooze), so no stale
        // exclusion applies, and moves only its genuine activity times to
        // eight days before the fixture newest time; fixture shifting
        // keeps that gap in the browser. The shipped file stays untouched.
        const dayMs = 24 * 60 * 60 * 1000;
        const allCards = items.flatMap((page) => {
          const result = page.result as { items?: Array<Record<string, unknown>> } | undefined;
          return Array.isArray(result?.items) ? result.items : [];
        });
        const newestAt = Math.max(
          0,
          ...allCards.flatMap((entry) =>
            [entry.lastActivityAt, entry.updatedAt, entry.createdAt].filter(
              (value): value is number => typeof value === "number" && Number.isFinite(value),
            ),
          ),
        );
        const plannedTemplate = allCards.find(
          (entry) =>
            entry.status === "planned" && Array.isArray(entry.links) && entry.links.length === 0,
        );
        if (!plannedTemplate) throw new Error("fixture has no clean planned card to copy");
        const staleAt = newestAt - 8 * dayMs;
        const staleCard: Record<string, unknown> = { ...plannedTemplate };
        staleCard.uid = "itm_browser_stale8";
        staleCard.number = 980;
        staleCard.title = "Browser stale check planned work";
        staleCard.status = "planned";
        staleCard.links = [];
        staleCard.assignee = null;
        staleCard.closedAt = null;
        staleCard.createdAt = staleAt - dayMs;
        staleCard.updatedAt = staleAt;
        staleCard.lastActivityAt = staleAt;
        delete staleCard.question;
        delete staleCard.wait;
        delete staleCard.snoozedUntil;
        const positiveItems = items.map((page, index) => {
          if (index !== 0) return page;
          const result = page.result as { items: Array<Record<string, unknown>> };
          return { ...page, result: { ...result, items: [...result.items, staleCard] } };
        });
        const aboveDir = join(dir, "above");
        const aboveFixture = join(aboveDir, "items.json");
        await mkdir(aboveDir, { recursive: true });
        await writeFile(aboveFixture, JSON.stringify(positiveItems));
        await writeFile(
          join(aboveDir, "messages.json"),
          await Bun.file(join(repoRoot, "fixtures/messages.json")).text(),
        );

        // Zero fixture: one fresh planned card, no messages.
        const card = { ...firstPage.result.items[0] } as Record<string, unknown>;
        card.status = "planned";
        delete card.question;
        card.assignee = null;
        const zeroItems = [{ ...firstPage, result: { ...firstPage.result, items: [card] } }];
        const zeroDir = join(dir, "zero");
        const zeroFixture = join(zeroDir, "items.json");
        await mkdir(zeroDir, { recursive: true });
        await writeFile(zeroFixture, JSON.stringify(zeroItems));
        await writeFile(
          join(zeroDir, "messages.json"),
          JSON.stringify({ ok: true, result: { messages: [] } }),
        );

        const mainServer = startServer(4397, aboveFixture);
        servers.push(mainServer);
        await waitForServer(4397, mainServer);
        const zeroServer = startServer(4398, zeroFixture);
        servers.push(zeroServer);
        await waitForServer(4398, zeroServer);

        chrome = Bun.spawn(
          [
            chromePath as string,
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            "--remote-debugging-port=9231",
            `--user-data-dir=${join(dir, "chrome-profile")}`,
            "--no-first-run",
            "about:blank",
          ],
          { stdout: "ignore", stderr: "ignore" },
        );
        const targets = await (async () => {
          const deadline = Date.now() + 20_000;
          while (Date.now() < deadline) {
            try {
              const response = await fetch("http://127.0.0.1:9231/json/list");
              if (response.ok)
                return (await response.json()) as Array<{ webSocketDebuggerUrl?: string }>;
            } catch {
              // Not up yet.
            }
            await Bun.sleep(200);
          }
          throw new Error("browser devtools endpoint never answered");
        })();
        const socket = new WebSocket(targets[0]?.webSocketDebuggerUrl as string);
        await new Promise<void>((resolve, reject) => {
          socket.onopen = () => resolve();
          socket.onerror = () => reject(new Error("devtools websocket failed"));
        });
        let sequence = 0;
        const pending = new Map<
          number,
          (message: { result?: { result?: { value?: unknown } } }) => void
        >();
        socket.onmessage = (event) => {
          const message = JSON.parse(String(event.data)) as {
            id?: number;
            result?: { result?: { value?: unknown } };
          };
          if (message.id && pending.has(message.id)) {
            pending.get(message.id)?.(message);
            pending.delete(message.id);
          }
        };
        const send = (method: string, params: Record<string, unknown> = {}) =>
          new Promise<{ result?: { result?: { value?: unknown } } }>((resolve) => {
            const id = ++sequence;
            pending.set(id, resolve);
            socket.send(JSON.stringify({ id, method, params }));
          });
        const evaluate = async <T>(expression: string): Promise<T> => {
          const reply = await send("Runtime.evaluate", { expression, returnByValue: true });
          return reply.result?.result?.value as T;
        };
        const loadBoard = async (port: number) => {
          await send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
          for (let attempt = 0; attempt < 80; attempt++) {
            const busy = await evaluate<string | undefined>(
              `document.getElementById("board")?.getAttribute("aria-busy")`,
            );
            if (busy === "false") break;
            await Bun.sleep(250);
          }
          await Bun.sleep(500);
        };

        try {
          await send("Page.enable");
          await send("Runtime.enable");
          await send("Emulation.setDeviceMetricsOverride", {
            width: 1280,
            height: 1000,
            deviceScaleFactor: 1,
            mobile: false,
          });

          await loadBoard(4397);
          const above = await badgeStates({ evaluate });
          expect(above.decisions?.rendered).toBe(true);
          expect(Number(above.decisions?.text)).toBeGreaterThan(0);
          expect(above.stale?.rendered).toBe(true);
          expect(above.stale?.hidden).toBe(false);
          expect(Number(above.stale?.text)).toBeGreaterThan(0);
          expect(above.stale?.width).toBeGreaterThan(0);
          expect(above.stale?.height).toBeGreaterThan(0);
          // Workers reads checking in fixture mode; it stays rendered.
          expect(above.orphans?.rendered).toBe(true);
          expect(above.orphans?.text).toBe("…");
          expect(above.messages?.rendered).toBe(true);
          expect(Number(above.messages?.text)).toBeGreaterThan(0);

          await loadBoard(4398);
          const zero = await badgeStates({ evaluate });
          expect(zero.decisions?.rendered).toBe(false);
          expect(zero.decisions?.hidden).toBe(true);
          expect(zero.stale?.rendered).toBe(false);
          expect(zero.stale?.hidden).toBe(true);
          expect(zero.messages?.rendered).toBe(false);
          expect(zero.messages?.hidden).toBe(true);
          expect(zero.orphans?.rendered).toBe(true);
          expect(zero.orphans?.text).toBe("…");
        } finally {
          socket.close();
        }
      } finally {
        for (const server of servers) server.kill();
        chrome?.kill();
        await rm(dir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
