import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNewCard, NEW_CARD_CHIEF_DONE_MEANS, type NewCardDeps } from "../src/client/new-card";
import { FakeDocument, type FakeElement } from "./fake-dom";

// The form module builds its picker options with document.createElement, so each
// world installs its own fake document while it runs and restores the last one
// after, leaving no global state behind for later test files.
const globals = globalThis as { document?: unknown; fetch?: unknown };
const previousDocument = globals.document;
const realFetch = globalThis.fetch;

interface Stopper {
  stop: () => void;
}
const stoppers: Stopper[] = [];

afterEach(() => {
  globals.document = previousDocument;
  for (const stopper of stoppers.splice(0)) {
    try {
      stopper.stop();
    } catch {
      // Already stopped by the test itself.
    }
  }
});

type FakeForm = FakeElement & { reset: () => void };
type FakeDialog = FakeElement & {
  api: { open: () => void; close: () => void };
};

interface World {
  dialog: FakeDialog;
  openButton: FakeElement;
  form: FakeForm;
  title: FakeElement;
  bot: FakeElement;
  botList: FakeElement;
  details: FakeElement;
  doneMeans: FakeElement;
  error: FakeElement;
  submitButton: FakeElement;
  cancel: FakeElement;
  close: FakeElement;
  saved: string[];
  uncertain: () => number;
}

function makeWorld(
  fetchFn: typeof fetch,
  knownBots: readonly string[] = ["Chief", "Atlas"],
): World {
  const doc = new FakeDocument();
  globals.document = doc;
  const mk = (tag: string) => doc.createElement(tag);
  const dialog = mk("ui-dialog") as FakeDialog;
  dialog.api = {
    open: () => {
      dialog.open = true;
    },
    close: () => {
      dialog.open = false;
    },
  };
  const form = mk("form") as FakeForm;
  form.reset = () => {};
  const elements = {
    dialog,
    openButton: mk("button"),
    form,
    title: mk("input"),
    bot: mk("input"),
    botList: mk("datalist"),
    details: mk("textarea"),
    doneMeans: mk("input"),
    error: mk("p"),
    submit: mk("button"),
    cancel: mk("button"),
    close: mk("button"),
  };
  elements.submit.textContent = "Save card";
  const saved: string[] = [];
  let uncertainCalls = 0;
  createNewCard({
    ...elements,
    onSaved: (message: string) => saved.push(message),
    onUncertain: () => {
      uncertainCalls++;
    },
    getKnownBots: () => knownBots,
    fetchFn,
  } as unknown as NewCardDeps);
  return {
    dialog,
    openButton: elements.openButton,
    form,
    title: elements.title,
    bot: elements.bot,
    botList: elements.botList,
    details: elements.details,
    doneMeans: elements.doneMeans,
    error: elements.error,
    submitButton: elements.submit,
    cancel: elements.cancel,
    close: elements.close,
    saved,
    uncertain: () => uncertainCalls,
  };
}

function fire(element: FakeElement, type: string) {
  element.dispatchEvent({
    type,
    preventDefault() {},
    stopPropagation() {},
  });
}

function submit(world: World) {
  fire(world.form, "submit");
}

function open(world: World) {
  fire(world.openButton, "click");
}

async function waitFor(check: () => boolean, label: string) {
  const deadline = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
}

interface SentBody {
  title?: unknown;
  details?: unknown;
  bot?: unknown;
  doneMeans?: unknown;
  idempotencyKey?: unknown;
}

function recordingFetch(
  respond: (body: SentBody, call: number) => { status: number; json: unknown } | "throw",
) {
  const calls: SentBody[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as SentBody;
    calls.push(body);
    const reply = respond(body, calls.length);
    if (reply === "throw") throw new TypeError("fetch failed");
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.json,
    } as Response;
  }) as typeof fetch;
  return { calls, fetchFn };
}

const keyOf = (body: SentBody) => String(body.idempotencyKey ?? "");

describe("new card form", () => {
  test("defaults to Chief with the default done-means and shows the Chief recipient", async () => {
    const { calls, fetchFn } = recordingFetch(() => ({
      status: 201,
      json: { ok: true, number: 7, title: "Make thing", woken: true, bot: "Chief" },
    }));
    const world = makeWorld(fetchFn);
    open(world);

    expect(world.bot.value).toBe("Chief");
    expect(world.doneMeans.value).toBe(NEW_CARD_CHIEF_DONE_MEANS);
    expect(world.botList.children.map((option) => option.value)).toEqual(["Chief", "Atlas"]);
    expect(world.dialog.open).toBe(true);

    world.title.value = "Make thing";
    world.details.value = "some details";
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.bot).toBe("Chief");
    expect(calls[0]?.doneMeans).toBe(NEW_CARD_CHIEF_DONE_MEANS);
    expect(keyOf(calls[0] as SentBody)).not.toBe("");
    expect(keyOf(calls[0] as SentBody).length).toBeLessThanOrEqual(128);
    expect(world.saved).toEqual(["Saved for Chief. Chief has been woken."]);
    expect(world.dialog.open).toBe(false);
    expect(world.title.value).toBe("");
  });

  test("a typed lower-case bot shows the response spelling, and edited done-means is kept", async () => {
    const { calls, fetchFn } = recordingFetch(() => ({
      status: 201,
      json: { ok: true, number: 8, title: "Atlas thing", woken: true, bot: "Atlas" },
    }));
    const world = makeWorld(fetchFn);
    open(world);

    world.bot.value = "atlas";
    fire(world.bot, "input");
    // Untouched done-means follows the bot to that bot's default wording.
    expect(world.doneMeans.value).toBe("Atlas routes it and links the work");

    world.doneMeans.value = "  Atlas ships it when checks pass  ";
    fire(world.doneMeans, "input");
    world.bot.value = "Chief";
    fire(world.bot, "change");
    // Edited done-means is the user's text now: a bot change leaves it alone.
    expect(world.doneMeans.value).toBe("  Atlas ships it when checks pass  ");

    world.bot.value = "atlas";
    fire(world.bot, "change");
    world.title.value = "Atlas thing";
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");

    expect(calls[0]?.bot).toBe("atlas");
    expect(calls[0]?.doneMeans).toBe("  Atlas ships it when checks pass  ");
    // The notice uses the response's stored spelling, not the typed "atlas".
    expect(world.saved).toEqual(["Saved for Atlas. Atlas has been woken."]);
  });

  test("the wake-missing fallback keeps the next-sweep wording for the chosen bot", async () => {
    const { fetchFn } = recordingFetch(() => ({
      status: 201,
      json: { ok: true, number: 9, title: "Later", woken: false, bot: "Atlas" },
    }));
    const world = makeWorld(fetchFn);
    open(world);
    world.bot.value = "Atlas";
    fire(world.bot, "input");
    world.title.value = "Later";
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(world.saved).toEqual(["Saved for Atlas. Atlas will pick it up at the next sweep."]);
  });

  test("a second submit while saving sends nothing more", async () => {
    let release: (reply: Response) => void = () => {};
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const calls: SentBody[] = [];
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body ?? "{}")) as SentBody);
      return gate;
    }) as typeof fetch;
    const world = makeWorld(fetchFn);
    open(world);
    world.title.value = "Once only";
    submit(world);
    submit(world);
    expect(calls).toHaveLength(1);

    release({
      ok: true,
      status: 201,
      json: async () => ({ ok: true, number: 1, title: "Once only", woken: true, bot: "Chief" }),
    } as Response);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(1);
    expect(world.saved).toEqual(["Saved for Chief. Chief has been woken."]);
  });

  test("a retry after a lost reply reuses the same save key", async () => {
    const { calls, fetchFn } = recordingFetch((_body, call) =>
      call === 1
        ? "throw"
        : {
            status: 201,
            json: { ok: true, number: 2, title: "Retry me", woken: false, bot: "Chief" },
          },
    );
    const world = makeWorld(fetchFn);
    open(world);
    world.title.value = "Retry me";
    submit(world);
    await waitFor(() => world.error.textContent.includes("not reachable"), "reachability error");
    expect(world.saved).toEqual([]);
    expect(world.title.value).toBe("Retry me");

    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(2);
    expect(keyOf(calls[0] as SentBody)).not.toBe("");
    expect(keyOf(calls[1] as SentBody)).toBe(keyOf(calls[0] as SentBody));
    expect(calls[1]).toEqual(calls[0]);
  });

  test("done-means typed back to the exact default still counts as edited and survives a bot change", async () => {
    const { calls, fetchFn } = recordingFetch(() => ({
      status: 201,
      json: { ok: true, number: 6, title: "Typed back", woken: true, bot: "Atlas" },
    }));
    const world = makeWorld(fetchFn);
    open(world);
    // Untouched, the field follows the bot's default wording.
    world.bot.value = "Atlas";
    fire(world.bot, "input");
    expect(world.doneMeans.value).toBe("Atlas routes it and links the work");

    // The user types custom text, then deletes it back to that exact default text.
    world.doneMeans.value = "My own finish line";
    fire(world.doneMeans, "input");
    world.doneMeans.value = "Atlas routes it and links the work";
    fire(world.doneMeans, "input");

    // Even though the text again equals a default, it was typed: a bot change
    // must not overwrite it with the new bot's default sentence.
    world.bot.value = "Chief";
    fire(world.bot, "change");
    expect(world.doneMeans.value).toBe("Atlas routes it and links the work");

    world.title.value = "Typed back";
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    // The text as entered is what is sent.
    expect(calls[0]?.doneMeans).toBe("Atlas routes it and links the work");
    expect(calls[0]?.bot).toBe("Chief");
  });

  test("an edited draft after a lost reply warns first and only then saves under a fresh key", async () => {
    const { calls, fetchFn } = recordingFetch((_body, call) =>
      call === 1
        ? "throw"
        : {
            status: 201,
            json: { ok: true, number: 5, title: "Edited retry", woken: true, bot: "Chief" },
          },
    );
    const world = makeWorld(fetchFn);
    open(world);
    world.title.value = "Edited retry";
    world.doneMeans.value = "First wording";
    fire(world.doneMeans, "input");
    submit(world);
    await waitFor(() => world.error.textContent.includes("not reachable"), "reachability error");
    const firstKey = keyOf(calls[0] as SentBody);
    expect(firstKey).not.toBe("");

    // Editing the draft and submitting must not silently reuse the old key:
    // the form warns that the previous save is unconfirmed and sends nothing.
    world.doneMeans.value = "Second wording";
    fire(world.doneMeans, "input");
    submit(world);
    await waitFor(
      () => world.error.textContent.includes("could not be confirmed"),
      "edited draft warning",
    );
    expect(world.error.textContent).toContain("Check the board");
    await Bun.sleep(30);
    expect(calls).toHaveLength(1);
    expect(world.saved).toEqual([]);

    // The explicit second submit saves the edited draft as a new card, fresh key.
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(2);
    expect(keyOf(calls[1] as SentBody)).not.toBe(firstKey);
    expect(calls[1]?.doneMeans).toBe("Second wording");
    expect(world.saved).toEqual(["Saved for Chief. Chief has been woken."]);
  });

  test("a draft edited back to the sent fields after a lost reply retries under the same key at once", async () => {
    const { calls, fetchFn } = recordingFetch((_body, call) =>
      call === 1
        ? "throw"
        : {
            status: 201,
            json: { ok: true, number: 5, title: "Reverted retry", woken: false, bot: "Chief" },
          },
    );
    const world = makeWorld(fetchFn);
    open(world);
    world.title.value = "Reverted retry";
    submit(world);
    await waitFor(() => world.error.textContent.includes("not reachable"), "reachability error");
    const firstKey = keyOf(calls[0] as SentBody);

    world.doneMeans.value = "Something else";
    fire(world.doneMeans, "input");
    world.doneMeans.value = NEW_CARD_CHIEF_DONE_MEANS;
    fire(world.doneMeans, "input");
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(2);
    expect(keyOf(calls[1] as SentBody)).toBe(firstKey);
  });

  test("an unknown bot shows the server refusal, saves nothing, and the corrected save gets a fresh key", async () => {
    const { calls, fetchFn } = recordingFetch((_body, call) =>
      call === 1
        ? { status: 400, json: { ok: false, error: "That bot is not available." } }
        : {
            status: 201,
            json: { ok: true, number: 3, title: "Fixed", woken: true, bot: "Atlas" },
          },
    );
    const world = makeWorld(fetchFn);
    open(world);
    world.title.value = "Fixed";
    world.bot.value = "Nope";
    fire(world.bot, "input");
    fire(world.bot, "change");
    submit(world);
    await waitFor(() => world.error.textContent === "That bot is not available.", "bot refusal");

    expect(world.saved).toEqual([]);
    expect(world.dialog.open).toBe(true);
    expect(world.title.value).toBe("Fixed");
    const refusedKey = keyOf(calls[0] as SentBody);
    expect(refusedKey).not.toBe("");

    world.bot.value = "Atlas";
    fire(world.bot, "input");
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(2);
    expect(keyOf(calls[1] as SentBody)).not.toBe(refusedKey);
    expect(world.saved).toEqual(["Saved for Atlas. Atlas has been woken."]);
  });

  test("a 409 shows the refusal once, refreshes the board, and the next submit uses a fresh key", async () => {
    const { calls, fetchFn } = recordingFetch((_body, call) => {
      if (call === 1) return "throw";
      if (call === 2) {
        return {
          status: 409,
          json: { ok: false, error: "That save key was already used for a different card." },
        };
      }
      return {
        status: 201,
        json: { ok: true, number: 4, title: "Again", woken: true, bot: "Chief" },
      };
    });
    const world = makeWorld(fetchFn);
    open(world);
    world.title.value = "Again";
    submit(world);
    await waitFor(() => world.error.textContent.includes("not reachable"), "reachability error");
    const firstKey = keyOf(calls[0] as SentBody);

    submit(world);
    await waitFor(
      () => world.error.textContent.includes("already used for a different card"),
      "conflict error",
    );
    await Bun.sleep(30);
    // Shown once: the conflict never retries itself.
    expect(calls).toHaveLength(2);
    expect(world.uncertain()).toBe(1);
    expect(world.saved).toEqual([]);
    expect(world.dialog.open).toBe(true);

    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(3);
    expect(keyOf(calls[2] as SentBody)).not.toBe(firstKey);
  });

  test("a fresh form session reseeds Chief and the default text and gets a fresh key", async () => {
    const { calls, fetchFn } = recordingFetch(() => ({
      status: 201,
      json: { ok: true, number: 5, title: "First", woken: true, bot: "Atlas" },
    }));
    const world = makeWorld(fetchFn);
    open(world);
    world.bot.value = "Atlas";
    fire(world.bot, "input");
    world.title.value = "First";
    submit(world);
    await waitFor(() => world.saved.length === 1, "first save");
    const firstKey = keyOf(calls[0] as SentBody);

    open(world);
    expect(world.bot.value).toBe("Chief");
    expect(world.doneMeans.value).toBe(NEW_CARD_CHIEF_DONE_MEANS);
    world.title.value = "Second";
    submit(world);
    await waitFor(() => world.saved.length === 2, "second save");
    expect(calls).toHaveLength(2);
    expect(keyOf(calls[1] as SentBody)).not.toBe(firstKey);
  });
});

/** A spawned board server on a random alternate port, with a fake orca CLI and a wake stub. */
async function writeFakeOrca(dir: string): Promise<{ cli: string; argsFile: string }> {
  const argsFile = join(dir, "orca-args.txt");
  await writeFile(argsFile, "");
  const cli = join(dir, "fake-orca");
  const created = JSON.stringify({ ok: true, result: { item: { uid: "itm_fake", number: 777 } } });
  const botsReply = JSON.stringify({
    ok: true,
    result: { bots: [{ name: "Chief" }, { name: "Atlas" }] },
  });
  await writeFile(
    cli,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" >> '${argsFile}'`,
      `printf '%s\\n' '---' >> '${argsFile}'`,
      'case " $* " in',
      '  *" item add "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "chief-home-session" ] || [ "$ORCA_AGENT_SESSION_ID" = "atlas-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      `    printf '%s\\n' '${created}'`,
      "    ;;",
      '  *"bot chats"*)',
      "    sid=chief-home-session",
      '    case " $* " in *"--bot Atlas"*) sid=atlas-home-session ;; esac',
      `    printf '{"ok":true,"result":{"chats":[{"id":"%s","home":true,"homeOf":"owner","closed":false}]}}\\n' "$sid"`,
      "    ;;",
      '  *"bot list"*)',
      `    printf '%s\\n' '${botsReply}'`,
      "    ;;",
      "  *)",
      `    printf '%s\\n' '{"ok":true,"result":{"items":[]}}'`,
      "    ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(cli, 0o755);
  return { cli, argsFile };
}

async function startBoard(
  env: Record<string, string>,
): Promise<{ port: number; stop: () => void }> {
  const port = 47_000 + Math.floor(Math.random() * 1_000);
  const proc = Bun.spawn(["bun", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), ORCA_BOARD_FIXTURE: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const board = {
    port,
    stop: () => proc.kill(),
  };
  stoppers.push(board);
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("orca-board on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return board;
}

function argBlocks(text: string): string[][] {
  return text
    .split("---\n")
    .map((block) => block.split("\n").filter(Boolean))
    .filter((block) => block.length > 0);
}

describe("new card form against the real server with stubbed CLI and wake", () => {
  test("an Atlas save retried after a lost reply makes one item and one Atlas wake", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-ui-"));
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    stoppers.push({ stop: () => stub.stop(true) });
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake\n`);
      const board = await startBoard({ ORCA_CLI: cli, ORCA_BOARD_WAKE_URL_FILE: wakeFile });

      const sent: SentBody[] = [];
      let loseReply = true;
      const fetchFn = (async (url: string, init?: RequestInit) => {
        expect(String(url)).toBe("/api/items");
        sent.push(JSON.parse(String(init?.body ?? "{}")) as SentBody);
        const response = await realFetch(`http://127.0.0.1:${board.port}/api/items`, init);
        if (loseReply) {
          loseReply = false;
          throw new TypeError("reply lost");
        }
        return response;
      }) as typeof fetch;

      const world = makeWorld(fetchFn);
      open(world);
      world.title.value = "Atlas integration card";
      world.bot.value = "atlas";
      fire(world.bot, "input");
      world.doneMeans.value = "  Atlas ships it  ";
      submit(world);
      await waitFor(() => world.error.textContent.includes("not reachable"), "lost reply error");
      // The server saved and woke Atlas even though this page never saw the reply.
      expect(seen).toEqual([{ bot: "Atlas", number: 777, title: "Atlas integration card" }]);
      expect(world.saved).toEqual([]);

      submit(world);
      await waitFor(() => world.saved.length === 1, "saved notice");

      expect(sent).toHaveLength(2);
      expect(keyOf(sent[0] as SentBody)).not.toBe("");
      expect(keyOf(sent[1] as SentBody)).toBe(keyOf(sent[0] as SentBody));
      expect(sent[1]?.bot).toBe("atlas");
      expect(world.saved).toEqual(["Saved for Atlas. Atlas has been woken."]);
      // One item and one wake in total: the retry repeated the first save.
      expect(seen).toEqual([{ bot: "Atlas", number: 777, title: "Atlas integration card" }]);
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      const adds = blocks.filter((block) => block.includes("item") && block.includes("add"));
      expect(adds).toHaveLength(1);
      expect(adds[0]).toContain("bot:Atlas");
      expect(adds[0]).toContain("Atlas ships it");
      expect(adds[0]).not.toContain("  Atlas ships it  ");
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unknown bot through the real server shows the refusal and makes no item or wake", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-ui-"));
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    stoppers.push({ stop: () => stub.stop(true) });
    try {
      const { cli, argsFile } = await writeFakeOrca(dir);
      const wakeFile = join(dir, "wake-url");
      await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake\n`);
      const board = await startBoard({ ORCA_CLI: cli, ORCA_BOARD_WAKE_URL_FILE: wakeFile });
      const fetchFn = (async (url: string, init?: RequestInit) =>
        realFetch(`http://127.0.0.1:${board.port}${String(url)}`, init)) as typeof fetch;

      const world = makeWorld(fetchFn);
      open(world);
      world.title.value = "Nobody card";
      world.bot.value = "Nope";
      fire(world.bot, "input");
      fire(world.bot, "change");
      submit(world);
      await waitFor(() => world.error.textContent === "That bot is not available.", "bot refusal");

      expect(world.saved).toEqual([]);
      expect(world.dialog.open).toBe(true);
      expect(seen).toEqual([]);
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      const adds = blocks.filter((block) => block.includes("item") && block.includes("add"));
      expect(adds).toHaveLength(0);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
