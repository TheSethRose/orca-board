import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNewCard,
  NEW_CARD_BODY_LIMIT_BYTES,
  type NewCardDeps,
  stagedFileCost,
  textFieldsFramingBytes,
} from "../src/client/new-card";
import { FakeDocument, FakeElement } from "./fake-dom";

// The form module builds its picker options with document.createElement, so each
// world installs its own fake document while it runs and restores the last one
// after, leaving no global state behind for later test files.
const globals = globalThis as { document?: unknown; fetch?: unknown; Element?: unknown };
const previousDocument = globals.document;
const previousElement = globals.Element;
const realFetch = globalThis.fetch;

interface Stopper {
  stop: () => void;
}
const stoppers: Stopper[] = [];

afterEach(() => {
  globals.document = previousDocument;
  globals.Element = previousElement;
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
  details: FakeElement;
  error: FakeElement;
  submitButton: FakeElement;
  cancel: FakeElement;
  close: FakeElement;
  saved: string[];
  uncertain: () => number;
  document: FakeDocument;
  attachRoot: FakeElement | null;
  dropHost: FakeElement | null;
}

function makeWorld(fetchFn: typeof fetch, opts: { attach?: boolean } = {}): World {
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
    details: mk("textarea"),
    error: mk("p"),
    submit: mk("button"),
    cancel: mk("button"),
    close: mk("button"),
  };
  elements.submit.textContent = "Save card";
  const saved: string[] = [];
  let uncertainCalls = 0;
  // Worlds with attaching install the fake Element the paste field check reads, plus
  // the attach mount and the dialog content the drop wiring hangs on.
  let attachRoot: FakeElement | null = null;
  let dropHost: FakeElement | null = null;
  if (opts.attach) {
    globals.Element = FakeElement;
    attachRoot = mk("div");
    dropHost = mk("div");
    dialog.append(dropHost);
    // The form and its fields sit inside the dialog, as in the real page: paste
    // scope checks read that containment, so the fake page keeps it too.
    form.append(
      elements.title,
      elements.details,
      elements.submit,
      elements.cancel,
      elements.close,
      elements.error,
    );
    dialog.append(form);
  }
  createNewCard({
    ...elements,
    onSaved: (message: string) => saved.push(message),
    onUncertain: () => {
      uncertainCalls++;
    },
    fetchFn,
    ...(attachRoot && dropHost ? { attachRoot, dropHost } : {}),
  } as unknown as NewCardDeps);
  return {
    dialog,
    openButton: elements.openButton,
    form,
    title: elements.title,
    details: elements.details,
    error: elements.error,
    submitButton: elements.submit,
    cancel: elements.cancel,
    close: elements.close,
    saved,
    uncertain: () => uncertainCalls,
    document: doc,
    attachRoot,
    dropHost,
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
  test("saves for Chief with an explicitly empty done-means and no bot named", async () => {
    const { calls, fetchFn } = recordingFetch(() => ({
      status: 201,
      json: { ok: true, number: 7, title: "Make thing", woken: true, bot: "Chief" },
    }));
    const world = makeWorld(fetchFn);
    open(world);
    expect(world.dialog.open).toBe(true);

    world.title.value = "Make thing";
    world.details.value = "some details";
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");

    expect(calls).toHaveLength(1);
    // No bot field at all: the server default lands the card on Chief. Done means is
    // sent explicitly empty, which the server stores empty for Chief to write later.
    expect("bot" in (calls[0] as SentBody)).toBe(false);
    expect(calls[0]?.doneMeans).toBe("");
    expect(calls[0]?.details).toBe("some details");
    expect(keyOf(calls[0] as SentBody)).not.toBe("");
    expect(keyOf(calls[0] as SentBody).length).toBeLessThanOrEqual(128);
    expect(world.saved).toEqual(["Saved for Chief. Chief has been woken."]);
    expect(world.dialog.open).toBe(false);
    expect(world.title.value).toBe("");
    expect(world.details.value).toBe("");
  });

  test("the wake-missing fallback keeps the next-sweep wording for Chief", async () => {
    const { fetchFn } = recordingFetch(() => ({
      status: 201,
      json: { ok: true, number: 9, title: "Later", woken: false, bot: "Chief" },
    }));
    const world = makeWorld(fetchFn);
    open(world);
    world.title.value = "Later";
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(world.saved).toEqual(["Saved for Chief. Chief will pick it up at the next sweep."]);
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
    await waitFor(() => calls.length === 1, "the single save call");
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
    world.details.value = "First wording";
    submit(world);
    await waitFor(() => world.error.textContent.includes("not reachable"), "reachability error");
    const firstKey = keyOf(calls[0] as SentBody);
    expect(firstKey).not.toBe("");

    // Editing the draft and submitting must not silently reuse the old key:
    // the form warns that the previous save is unconfirmed and sends nothing.
    world.details.value = "Second wording";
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
    expect(calls[1]?.details).toBe("Second wording");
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
    world.details.value = "First details";
    submit(world);
    await waitFor(() => world.error.textContent.includes("not reachable"), "reachability error");
    const firstKey = keyOf(calls[0] as SentBody);

    world.details.value = "Something else";
    world.details.value = "First details";
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(2);
    expect(keyOf(calls[1] as SentBody)).toBe(firstKey);
  });

  test("a server refusal keeps the draft open, and the next save gets a fresh key", async () => {
    const { calls, fetchFn } = recordingFetch((_body, call) =>
      call === 1
        ? { status: 400, json: { ok: false, error: "That save was refused." } }
        : {
            status: 201,
            json: { ok: true, number: 3, title: "Fixed", woken: true, bot: "Chief" },
          },
    );
    const world = makeWorld(fetchFn);
    open(world);
    world.title.value = "Fixed";
    world.details.value = "kept details";
    submit(world);
    await waitFor(() => world.error.textContent === "That save was refused.", "save refusal");

    expect(world.saved).toEqual([]);
    expect(world.dialog.open).toBe(true);
    expect(world.title.value).toBe("Fixed");
    expect(world.details.value).toBe("kept details");
    const refusedKey = keyOf(calls[0] as SentBody);
    expect(refusedKey).not.toBe("");

    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(2);
    expect(keyOf(calls[1] as SentBody)).not.toBe(refusedKey);
    expect(world.saved).toEqual(["Saved for Chief. Chief has been woken."]);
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

  test("a fresh form session starts empty and gets a fresh key", async () => {
    const { calls, fetchFn } = recordingFetch(() => ({
      status: 201,
      json: { ok: true, number: 5, title: "First", woken: true, bot: "Chief" },
    }));
    const world = makeWorld(fetchFn);
    open(world);
    world.title.value = "First";
    world.details.value = "first details";
    submit(world);
    await waitFor(() => world.saved.length === 1, "first save");
    const firstKey = keyOf(calls[0] as SentBody);

    open(world);
    expect(world.title.value).toBe("");
    expect(world.details.value).toBe("");
    world.title.value = "Second";
    submit(world);
    await waitFor(() => world.saved.length === 2, "second save");
    expect(calls).toHaveLength(2);
    expect(keyOf(calls[1] as SentBody)).not.toBe(firstKey);
    expect(calls[1]?.doneMeans).toBe("");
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
      '  *" item comment "*)',
      `    [ "$ORCA_AGENT_SESSION_ID" = "chief-home-session" ] || [ "$ORCA_AGENT_SESSION_ID" = "atlas-home-session" ] || { printf '%s\\n' 'missing caller session' >&2; exit 42; }`,
      '    case " $* " in *bad*) printf \'%s\\n\' \'{"ok":false,"error":{"message":"stub comment failure"}}\' >&2; exit 1 ;; esac',
      `    printf '%s\\n' '{"ok":true,"result":{"eventId":"e9"}}'`,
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
  test("a Chief save retried after a lost reply makes one item and one Chief wake", async () => {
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
      world.title.value = "Chief integration card";
      world.details.value = "  integration details  ";
      submit(world);
      await waitFor(() => world.error.textContent.includes("not reachable"), "lost reply error");
      // The server saved and woke Chief even though this page never saw the reply.
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Chief integration card" }]);
      expect(world.saved).toEqual([]);

      submit(world);
      await waitFor(() => world.saved.length === 1, "saved notice");

      expect(sent).toHaveLength(2);
      expect(keyOf(sent[0] as SentBody)).not.toBe("");
      expect(keyOf(sent[1] as SentBody)).toBe(keyOf(sent[0] as SentBody));
      // The form names no bot and sends done-means explicitly empty.
      expect("bot" in (sent[0] as SentBody)).toBe(false);
      expect(sent[0]?.doneMeans).toBe("");
      expect(world.saved).toEqual(["Saved for Chief. Chief has been woken."]);
      // One item and one wake in total: the retry repeated the first save.
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Chief integration card" }]);
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      const adds = blocks.filter((block) => block.includes("item") && block.includes("add"));
      expect(adds).toHaveLength(1);
      expect(adds[0]).toContain("bot:Chief");
      expect(adds[0]).toContain("  integration details  ");
      // The empty done-means argument sits between --done-means and --for.
      const add = adds[0] as string[];
      expect(add[add.indexOf("--done-means") + 1]).toBe("--for");
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

type RecordedCall = {
  jsonBody: SentBody | null;
  form: { fields: Record<string, string>; files: File[] } | null;
};

/** Records each save call in either shape: the JSON body, or the multipart fields and files. */
function recordingFetchAny(respond: (call: number) => { status: number; json: unknown } | "throw") {
  const calls: RecordedCall[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    let jsonBody: SentBody | null = null;
    let form: RecordedCall["form"] = null;
    if (init?.body instanceof FormData) {
      form = { fields: {}, files: [] };
      for (const [key, value] of init.body.entries()) {
        if (key === "file" && typeof value !== "string") form.files.push(value as File);
        else if (typeof value === "string") form.fields[key] = value;
      }
    } else if (typeof init?.body === "string") {
      jsonBody = JSON.parse(init.body) as SentBody;
    }
    calls.push({ jsonBody, form });
    const reply = respond(calls.length);
    if (reply === "throw") throw new TypeError("fetch failed");
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.json,
    } as Response;
  }) as typeof fetch;
  return { calls, fetchFn };
}

function stagedWorld(fetchFn: typeof fetch): World {
  const world = makeWorld(fetchFn, { attach: true });
  open(world);
  return world;
}

function stagedRows(world: World): FakeElement[] {
  return world.attachRoot?.querySelectorAll(".pending-attachment") ?? [];
}

function stagedInput(world: World): FakeElement {
  const input = world.attachRoot?.querySelector(".attach-input");
  if (!input) throw new Error("no attach input");
  return input;
}

/** Dispatches one paste on the document; returns whether the handler prevented it. */
function pasteClipboard(
  world: World,
  clipboardData: unknown,
  target: FakeElement = world.dialog,
): boolean {
  let prevented = false;
  world.document.dispatchEvent({
    type: "paste",
    target,
    clipboardData,
    preventDefault() {
      prevented = true;
    },
  });
  return prevented;
}

function pasteFiles(world: World, files: File[], target: FakeElement = world.dialog) {
  return pasteClipboard(world, { files }, target);
}

/**
 * The items-only clipboard shape some screenshot paths deliver: no file list at
 * all, one file-kind item whose getAsFile() gives the picture, and no text.
 */
function pasteItemsOnly(world: World, files: File[], target: FakeElement = world.dialog) {
  return pasteClipboard(
    world,
    {
      files: [],
      items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
      types: ["image/png"],
      getData: () => "",
    },
    target,
  );
}

function pickFiles(world: World, files: File[]) {
  const input = stagedInput(world) as FakeElement & { files: File[] | null };
  input.files = files;
  fire(input, "change");
}

function dropFiles(world: World, files: File[]) {
  if (!world.dropHost) throw new Error("no drop host");
  world.dropHost.dispatchEvent({
    type: "drop",
    dataTransfer: { files, types: ["Files"] },
    preventDefault() {},
  });
}

const textFile = (name: string) => new File([name], name, { type: "text/plain" });
const imageFile = (name: string) => new File([name], name, { type: "image/png" });

/**
 * A stand-in file with small real content but a declared size: staging reads the
 * declared size, so total-limit tests need no hundred-megabyte allocations. The
 * content digest still hashes the real bytes, exactly as for a genuine file.
 */
function declaredSizeFile(name: string, declaredBytes: number, content = "x"): File {
  const file = new File([content], name, { type: "text/plain" });
  Object.defineProperty(file, "size", { value: declaredBytes });
  return file;
}

describe("new card form staging files", () => {
  test("paste stages an image thumbnail and a file row, each with a remove button", () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = stagedWorld(fetchFn);
    pasteFiles(world, [imageFile("shot.png"), textFile("notes.txt")]);

    const rows = stagedRows(world);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("shot.png");
    expect(world.attachRoot?.querySelector(".attachment-thumb-img")).not.toBeNull();
    expect(rows[1]?.textContent).toContain("notes.txt");
    expect(world.attachRoot?.querySelectorAll(".pending-remove")).toHaveLength(2);
  });

  test("an items-only paste stages a thumbnail preview, and remove takes it back", () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = stagedWorld(fetchFn);
    const prevented = pasteItemsOnly(world, [imageFile("items-shot.png")]);
    expect(prevented).toBe(true);

    const rows = stagedRows(world);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("items-shot.png");
    expect(world.attachRoot?.querySelector(".attachment-thumb-img")).not.toBeNull();

    const remove = world.attachRoot?.querySelectorAll(".pending-remove")[0];
    if (!remove) throw new Error("no remove button");
    fire(remove, "click");
    expect(stagedRows(world)).toHaveLength(0);
  });

  test("a picture-only paste into Title or Details attaches, previews, and removes", () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = stagedWorld(fetchFn);
    // The pop-up opens with focus in Title, so this is the plain Cmd+V screenshot
    // flow: no text on the clipboard for the field to take, so it attaches there.
    expect(pasteItemsOnly(world, [imageFile("title-shot.png")], world.title)).toBe(true);
    expect(stagedRows(world)).toHaveLength(1);
    expect(world.attachRoot?.querySelector(".attachment-thumb-img")).not.toBeNull();
    const removeTitle = world.attachRoot?.querySelectorAll(".pending-remove")[0];
    if (!removeTitle) throw new Error("no remove button");
    fire(removeTitle, "click");
    expect(stagedRows(world)).toHaveLength(0);

    expect(pasteItemsOnly(world, [imageFile("details-shot.png")], world.details)).toBe(true);
    expect(stagedRows(world)).toHaveLength(1);
    expect(stagedRows(world)[0]?.textContent).toContain("details-shot.png");
  });

  test("pasting text into Title or Details pastes text and stages nothing, picture or not", () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = stagedWorld(fetchFn);
    const shot = imageFile("alongside.png");
    const withText = {
      files: [shot],
      items: [{ kind: "file", type: "image/png", getAsFile: () => shot }],
      types: ["text/plain", "image/png"],
      getData: (format: string) => (format === "text/plain" ? "typed words" : ""),
    };
    // Field target wins when the clipboard carries text: nothing is prevented,
    // so the browser pastes the text into the field as normal.
    expect(pasteClipboard(world, withText, world.title)).toBe(false);
    expect(stagedRows(world)).toHaveLength(0);
    expect(pasteClipboard(world, withText, world.details)).toBe(false);
    expect(stagedRows(world)).toHaveLength(0);

    // Text alone attaches nothing and prevents nothing, anywhere in the pop-up.
    const textOnly = {
      files: [],
      items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
      types: ["text/plain"],
      getData: () => "plain words",
    };
    expect(pasteClipboard(world, textOnly, world.dialog)).toBe(false);
    expect(pasteClipboard(world, textOnly, world.title)).toBe(false);
    expect(stagedRows(world)).toHaveLength(0);
  });

  test("paste with the pop-up closed, or outside it, stages nothing", () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = makeWorld(fetchFn, { attach: true });
    expect(pasteFiles(world, [textFile("closed.txt")])).toBe(false);
    expect(pasteItemsOnly(world, [imageFile("closed.png")])).toBe(false);
    expect(stagedRows(world)).toHaveLength(0);

    open(world);
    // Outside the pop-up (the board behind it, or the details surface): the open
    // dialog alone is not enough; the paste must land inside the pop-up.
    expect(pasteFiles(world, [textFile("outside.txt")], world.openButton)).toBe(false);
    expect(pasteItemsOnly(world, [imageFile("outside.png")], world.openButton)).toBe(false);
    expect(stagedRows(world)).toHaveLength(0);
  });

  test("paste onto a button inside the pop-up attaches, like the details window", () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = stagedWorld(fetchFn);
    expect(pasteFiles(world, [textFile("button.txt")], world.submitButton)).toBe(true);
    expect(stagedRows(world)).toHaveLength(1);
    expect(stagedRows(world)[0]?.textContent).toContain("button.txt");
  });

  test("the picker stages a preview, and picking the same file again stages a second copy", () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = stagedWorld(fetchFn);
    const file = textFile("picked.txt");
    pickFiles(world, [file]);
    expect(stagedRows(world)).toHaveLength(1);
    expect(stagedRows(world)[0]?.textContent).toContain("picked.txt");

    // Duplicates follow the details: picking the same file again attaches it again.
    pickFiles(world, [file]);
    expect(stagedRows(world)).toHaveLength(2);
  });

  test("dragging files over shows the overlay and dropping stages them", () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = stagedWorld(fetchFn);
    const overlay = world.dropHost?.querySelector(".drop-overlay");
    if (!world.dropHost || !overlay) throw new Error("no drop overlay");
    expect(overlay.textContent).toBe("Drop files to attach");
    expect(overlay.hidden).toBe(true);

    world.dropHost.dispatchEvent({
      type: "dragenter",
      dataTransfer: { types: ["Files"] },
      preventDefault() {},
    });
    expect(overlay.hidden).toBe(false);

    dropFiles(world, [imageFile("dropped.png")]);
    expect(stagedRows(world)).toHaveLength(1);
    expect(stagedRows(world)[0]?.textContent).toContain("dropped.png");
    expect(overlay.hidden).toBe(true);
  });

  test("remove deletes only that staged file", async () => {
    const { calls, fetchFn } = recordingFetchAny(() => ({
      status: 201,
      json: {
        ok: true,
        number: 11,
        title: "Kept one",
        woken: true,
        bot: "Chief",
        attachments: { saved: 1, failures: [] },
      },
    }));
    const world = stagedWorld(fetchFn);
    pasteFiles(world, [textFile("gone.txt"), textFile("kept.txt")]);
    const firstRemove = world.attachRoot?.querySelectorAll(".pending-remove")[0];
    if (!firstRemove) throw new Error("no remove button");
    fire(firstRemove, "click");
    expect(stagedRows(world)).toHaveLength(1);
    expect(stagedRows(world)[0]?.textContent).toContain("kept.txt");

    world.title.value = "Kept one";
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.form?.files.map((file) => file.name)).toEqual(["kept.txt"]);
  });

  test("cancel discards staged files, sends nothing, and reopening starts empty", async () => {
    const { calls, fetchFn } = recordingFetchAny(() => ({
      status: 201,
      json: { ok: true, number: 12, title: "Clean", woken: true, bot: "Chief" },
    }));
    const world = stagedWorld(fetchFn);
    pasteFiles(world, [textFile("discarded.txt")]);
    expect(stagedRows(world)).toHaveLength(1);

    fire(world.cancel, "click");
    expect(world.dialog.open).toBe(false);
    expect(calls).toHaveLength(0);
    expect(stagedRows(world)).toHaveLength(0);

    open(world);
    expect(stagedRows(world)).toHaveLength(0);
    world.title.value = "Clean";
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    // No staged files means the plain JSON save, exactly as before attaching existed.
    expect(calls[0]?.form).toBeNull();
    expect(calls[0]?.jsonBody?.title).toBe("Clean");
  });

  test("a staged save sends the files in order and the notice names the failed file", async () => {
    const { calls, fetchFn } = recordingFetchAny(() => ({
      status: 201,
      json: {
        ok: true,
        number: 13,
        title: "With files",
        woken: true,
        bot: "Chief",
        attachments: {
          saved: 1,
          failures: [{ filename: "bad.png", error: "Could not attach the file. Try again." }],
        },
      },
    }));
    const world = stagedWorld(fetchFn);
    world.title.value = "With files";
    pasteFiles(world, [textFile("good.txt"), imageFile("bad.png")]);
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");

    expect(calls[0]?.form?.fields.title).toBe("With files");
    // No bot is sent (Chief is the server default) and done-means is explicitly empty.
    expect("bot" in (calls[0]?.form?.fields ?? {})).toBe(false);
    expect(calls[0]?.form?.fields.doneMeans).toBe("");
    expect(calls[0]?.form?.files.map((file) => file.name)).toEqual(["good.txt", "bad.png"]);
    expect(world.saved).toEqual([
      "Saved for Chief. Chief has been woken. " +
        "Couldn’t attach bad.png: Could not attach the file. Try again. " +
        "The card was still saved, and Chief was woken once with the files that did attach.",
    ]);
    expect(stagedRows(world)).toHaveLength(0);
  });

  test("a retry after a lost reply reuses the key and the staged set; an edited set warns first", async () => {
    const { calls, fetchFn } = recordingFetchAny((call) =>
      call < 3
        ? "throw"
        : {
            status: 201,
            json: {
              ok: true,
              number: 14,
              title: "Retry files",
              woken: false,
              bot: "Chief",
              attachments: { saved: 1, failures: [] },
            },
          },
    );
    const world = stagedWorld(fetchFn);
    world.title.value = "Retry files";
    pasteFiles(world, [textFile("retry.txt")]);
    submit(world);
    await waitFor(() => world.error.textContent.includes("not reachable"), "lost reply error");
    expect(stagedRows(world)).toHaveLength(1);

    // Unchanged retry: same key, same staged file, no warning.
    submit(world);
    await waitFor(() => calls.length === 2, "second save call");
    await waitFor(() => world.error.textContent.includes("not reachable"), "second lost reply");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.form?.fields.idempotencyKey).toBe(calls[0]?.form?.fields.idempotencyKey);
    expect(calls[1]?.form?.files.map((file) => file.name)).toEqual(["retry.txt"]);

    // Editing the staged set after the lost replies warns first and sends nothing.
    const remove = world.attachRoot?.querySelectorAll(".pending-remove")[0];
    if (!remove) throw new Error("no remove button");
    fire(remove, "click");
    pasteFiles(world, [textFile("other.txt")]);
    submit(world);
    await waitFor(
      () => world.error.textContent.includes("could not be confirmed"),
      "edited staged set warning",
    );
    await Bun.sleep(30);
    expect(calls).toHaveLength(2);

    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(3);
    expect(calls[2]?.form?.fields.idempotencyKey).not.toBe(calls[0]?.form?.fields.idempotencyKey);
    expect(calls[2]?.form?.files.map((file) => file.name)).toEqual(["other.txt"]);
  });

  test("swapping in different bytes with the same name and size after a lost reply warns first", async () => {
    const { calls, fetchFn } = recordingFetchAny((call) =>
      call === 1
        ? "throw"
        : {
            status: 201,
            json: {
              ok: true,
              number: 15,
              title: "Swapped bytes",
              woken: true,
              bot: "Chief",
              attachments: { saved: 1, failures: [] },
            },
          },
    );
    const world = stagedWorld(fetchFn);
    world.title.value = "Swapped bytes";
    pasteFiles(world, [new File(["aaaa"], "swap.txt", { type: "text/plain" })]);
    submit(world);
    await waitFor(() => world.error.textContent.includes("not reachable"), "lost reply error");
    expect(calls).toHaveLength(1);

    // Same name, same size, same type, different bytes: the content changed, so the
    // first submit only warns and sends nothing under the old key.
    const remove = world.attachRoot?.querySelectorAll(".pending-remove")[0];
    if (!remove) throw new Error("no remove button");
    fire(remove, "click");
    pasteFiles(world, [new File(["bbbb"], "swap.txt", { type: "text/plain" })]);
    submit(world);
    await waitFor(
      () => world.error.textContent.includes("could not be confirmed"),
      "bytes-swapped warning",
    );
    await Bun.sleep(30);
    expect(calls).toHaveLength(1);
    expect(world.saved).toEqual([]);

    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.form?.fields.idempotencyKey).not.toBe(calls[0]?.form?.fields.idempotencyKey);
    const swapped = calls[1]?.form?.files[0];
    if (!swapped) throw new Error("no sent file");
    expect(await swapped.text()).toBe("bbbb");
  });

  test("re-staging identical bytes after a lost reply retries under the same key with no warning", async () => {
    const { calls, fetchFn } = recordingFetchAny((call) =>
      call === 1
        ? "throw"
        : {
            status: 201,
            json: {
              ok: true,
              number: 16,
              title: "Identical bytes",
              woken: true,
              bot: "Chief",
              attachments: { saved: 1, failures: [] },
            },
          },
    );
    const world = stagedWorld(fetchFn);
    world.title.value = "Identical bytes";
    pasteFiles(world, [new File(["aaaa"], "same.txt", { type: "text/plain" })]);
    submit(world);
    await waitFor(() => world.error.textContent.includes("not reachable"), "lost reply error");

    const remove = world.attachRoot?.querySelectorAll(".pending-remove")[0];
    if (!remove) throw new Error("no remove button");
    fire(remove, "click");
    pasteFiles(world, [new File(["aaaa"], "same.txt", { type: "text/plain" })]);
    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.form?.fields.idempotencyKey).toBe(calls[0]?.form?.fields.idempotencyKey);
    const resent = calls[1]?.form?.files[0];
    if (!resent) throw new Error("no sent file");
    expect(await resent.text()).toBe("aaaa");
  });

  test("removing one staged file after an uncertain reply counts as an edited draft", async () => {
    const { calls, fetchFn } = recordingFetchAny((call) =>
      call === 1
        ? "throw"
        : {
            status: 201,
            json: {
              ok: true,
              number: 17,
              title: "Removed one",
              woken: true,
              bot: "Chief",
              attachments: { saved: 1, failures: [] },
            },
          },
    );
    const world = stagedWorld(fetchFn);
    world.title.value = "Removed one";
    pasteFiles(world, [textFile("gone.txt"), textFile("kept.txt")]);
    submit(world);
    await waitFor(() => world.error.textContent.includes("not reachable"), "lost reply error");

    const remove = world.attachRoot?.querySelectorAll(".pending-remove")[0];
    if (!remove) throw new Error("no remove button");
    fire(remove, "click");
    submit(world);
    await waitFor(
      () => world.error.textContent.includes("could not be confirmed"),
      "remove-one warning",
    );
    await Bun.sleep(30);
    expect(calls).toHaveLength(1);

    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.form?.fields.idempotencyKey).not.toBe(calls[0]?.form?.fields.idempotencyKey);
    expect(calls[1]?.form?.files.map((file) => file.name)).toEqual(["kept.txt"]);
  });

  test("files past the total staged limit are not staged and are named in the form", async () => {
    const { calls, fetchFn } = recordingFetchAny(() => ({
      status: 201,
      json: {
        ok: true,
        number: 18,
        title: "Total limit",
        woken: true,
        bot: "Chief",
        attachments: { saved: 10, failures: [] },
      },
    }));
    const world = stagedWorld(fetchFn);
    world.title.value = "Total limit";
    const unit = 10 * 1024 * 1024;
    // Eleven declared-10MiB stand-ins (small real content, declared sizes): the first
    // ten fill the staged total exactly, the eleventh is excluded by name.
    pasteFiles(
      world,
      Array.from({ length: 11 }, (_unused, index) =>
        declaredSizeFile(`big-${index + 1}.txt`, unit),
      ),
    );
    expect(stagedRows(world)).toHaveLength(10);
    expect(world.attachRoot?.textContent).toContain(
      "big-11.txt was not added: over the total size limit.",
    );

    submit(world);
    await waitFor(() => world.saved.length === 1, "saved notice");
    expect(calls[0]?.form?.files.map((file) => file.name)).toEqual(
      Array.from({ length: 10 }, (_unused, index) => `big-${index + 1}.txt`),
    );
    expect(world.saved).toEqual(["Saved for Chief. Chief has been woken."]);
  });

  test("many small files are excluded by name at the framing boundary, down to a fitting body", async () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = stagedWorld(fetchFn);
    world.title.value = "Framing budget";
    // Stand-ins again: one real byte each, 30,000 declared bytes, 240-byte names.
    // Their file bytes alone would fit the old byte-only cap for about 3,495 files,
    // but each part framing (about 400 bytes) pushes the serialized body past the
    // server request cap long before that, so staging must stop earlier by name.
    const nameOf = (index: number) => `f${index}-` + "n".repeat(232) + ".txt";
    const files = Array.from({ length: 3600 }, (_unused, index) =>
      declaredSizeFile(nameOf(index + 1), 30_000),
    );
    pasteFiles(world, files);
    const stagedCount = stagedRows(world).length;
    expect(stagedCount).toBeGreaterThan(3000);
    expect(stagedCount).toBeLessThan(3495);
    expect(world.attachRoot?.textContent).toContain(
      `${nameOf(stagedCount + 1)} was not added: over the total size limit.`,
    );

    // The serialized body for the staged set, adjusted stand-in bytes for declared
    // sizes, fits the server cap; adding the first excluded file passes it.
    async function adjustedBodyLength(list: File[]): Promise<number> {
      const form = new FormData();
      form.append("title", "Framing budget");
      form.append("details", "");
      form.append("doneMeans", "");
      form.append("idempotencyKey", "k".repeat(36));
      for (const file of list) form.append("file", file);
      const serialized = await new Request("http://127.0.0.1/", {
        method: "POST",
        body: form,
      }).arrayBuffer();
      const declared = list.reduce((sum, file) => sum + file.size, 0);
      // Each stand-in carries one real byte where its declared size will be sent.
      return serialized.byteLength - list.length + declared;
    }
    const staged = files.slice(0, stagedCount);
    // The real serialization (adjusted from stand-in bytes to declared sizes)
    // fits the server cap, with the allowance formula's margin to spare.
    expect(await adjustedBodyLength(staged)).toBeLessThanOrEqual(NEW_CARD_BODY_LIMIT_BYTES);
    // And the staged prefix is exactly the largest one the cost budget admits:
    // one more file's cost (bytes plus framing) plus the field reserve passes it.
    const firstExcluded = files[stagedCount] as File;
    const reserve = textFieldsFramingBytes(
      new TextEncoder().encode("Framing budget").byteLength,
      0,
      36,
    );
    const costOf = (list: File[]) => list.reduce((sum, file) => sum + stagedFileCost(file), 0);
    expect(costOf(staged) + reserve).toBeLessThanOrEqual(NEW_CARD_BODY_LIMIT_BYTES);
    expect(costOf([...staged, firstExcluded]) + reserve).toBeGreaterThan(NEW_CARD_BODY_LIMIT_BYTES);
  });

  test("a later small file still stages in the same batch after an over-total file is excluded", () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = stagedWorld(fetchFn);
    pasteFiles(world, [
      declaredSizeFile("huge.txt", NEW_CARD_BODY_LIMIT_BYTES + 1),
      textFile("small.txt"),
    ]);
    expect(stagedRows(world)).toHaveLength(1);
    expect(stagedRows(world)[0]?.textContent).toContain("small.txt");
    expect(world.attachRoot?.textContent).toContain(
      "huge.txt was not added: over the total size limit.",
    );
  });

  test("a single file over the per-file limit still stages, for the save-time refusal by name", () => {
    const { fetchFn } = recordingFetchAny(() => ({ status: 500, json: { ok: false } }));
    const world = stagedWorld(fetchFn);
    pasteFiles(world, [declaredSizeFile("over-one.txt", 11 * 1024 * 1024)]);
    expect(stagedRows(world)).toHaveLength(1);
    expect(world.attachRoot?.textContent).not.toContain("was not added");
  });
});

function blockIndexes(blocks: string[][], pred: (block: string[]) => boolean): number[] {
  return blocks.map((block, index) => (pred(block) ? index : -1)).filter((index) => index >= 0);
}

describe("new card form attaching files against the real server with stubbed CLI and wake", () => {
  async function stagedBoard() {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-newcard-attach-"));
    const seen: unknown[] = [];
    const { cli, argsFile } = await writeFakeOrca(dir);
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.json().catch(() => null);
        seen.push(body);
        appendFileSync(argsFile, `wake ${JSON.stringify(body)}\n---\n`);
        return new Response(null, { status: 200 });
      },
    });
    stoppers.push({ stop: () => stub.stop(true) });
    const wakeFile = join(dir, "wake-url");
    await writeFile(wakeFile, `http://127.0.0.1:${stub.port}/fake-wake\n`);
    const board = await startBoard({ ORCA_CLI: cli, ORCA_BOARD_WAKE_URL_FILE: wakeFile });
    return { dir, seen, argsFile, stub, board };
  }

  const isAdd = (block: string[]) => block.includes("item") && block.includes("add");
  const isComment = (block: string[]) => block.includes("item") && block.includes("comment");
  const isWake = (block: string[]) => block.some((line) => line.startsWith("wake "));

  test("files are stored on the new Chief item before the single Chief wake", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      const fetchFn = (async (url: string, init?: RequestInit) =>
        realFetch(`http://127.0.0.1:${board.port}${String(url)}`, init)) as typeof fetch;
      const world = stagedWorld(fetchFn);
      world.title.value = "Chief files card";
      pasteFiles(world, [imageFile("shot.png"), textFile("notes.txt")]);
      submit(world);
      await waitFor(() => world.saved.length === 1, "saved notice");
      expect(world.saved).toEqual(["Saved for Chief. Chief has been woken."]);

      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      const adds = blockIndexes(blocks, isAdd);
      const comments = blockIndexes(blocks, isComment);
      const wakes = blockIndexes(blocks, isWake);
      expect(adds).toHaveLength(1);
      expect(comments).toHaveLength(2);
      expect(wakes).toHaveLength(1);
      expect(blocks[adds[0] as number]).toContain("bot:Chief");
      // The empty done-means argument sits between --done-means and --for.
      const add = blocks[adds[0] as number] as string[];
      expect(add[add.indexOf("--done-means") + 1]).toBe("--for");
      for (const index of comments) {
        expect(blocks[index]).toContain("itm_fake");
        expect(adds[0] as number).toBeLessThan(index);
        expect(index).toBeLessThan(wakes[0] as number);
      }
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Chief files card" }]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an items-only pasted picture is stored on the new item before the single wake", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      const fetchFn = (async (url: string, init?: RequestInit) =>
        realFetch(`http://127.0.0.1:${board.port}${String(url)}`, init)) as typeof fetch;
      const world = stagedWorld(fetchFn);
      world.title.value = "Items paste card";
      pasteItemsOnly(world, [imageFile("items-shot.png")]);
      expect(stagedRows(world)).toHaveLength(1);
      submit(world);
      await waitFor(() => world.saved.length === 1, "saved notice");
      expect(world.saved).toEqual(["Saved for Chief. Chief has been woken."]);

      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      const adds = blockIndexes(blocks, isAdd);
      const comments = blockIndexes(blocks, isComment);
      const wakes = blockIndexes(blocks, isWake);
      expect(adds).toHaveLength(1);
      expect(comments).toHaveLength(1);
      expect(wakes).toHaveLength(1);
      expect(blocks[adds[0] as number]).toContain("bot:Chief");
      expect(adds[0] as number).toBeLessThan(comments[0] as number);
      expect(comments[0] as number).toBeLessThan(wakes[0] as number);
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Items paste card" }]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("one failed file still saves the card, attaches the rest, and wakes exactly once", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      const fetchFn = (async (url: string, init?: RequestInit) =>
        realFetch(`http://127.0.0.1:${board.port}${String(url)}`, init)) as typeof fetch;
      const world = stagedWorld(fetchFn);
      world.title.value = "Partial files card";
      pasteFiles(world, [textFile("good.txt"), imageFile("bad.png")]);
      submit(world);
      await waitFor(() => world.saved.length === 1, "saved notice");

      expect(world.saved).toEqual([
        "Saved for Chief. Chief has been woken. " +
          "Couldn’t attach bad.png: Could not attach the file. Try again. " +
          "The card was still saved, and Chief was woken once with the files that did attach.",
      ]);
      const blocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blockIndexes(blocks, isAdd)).toHaveLength(1);
      const comments = blockIndexes(blocks, isComment);
      expect(comments).toHaveLength(2);
      const wakes = blockIndexes(blocks, isWake);
      expect(wakes).toHaveLength(1);
      expect(Math.max(...comments)).toBeLessThan(wakes[0] as number);
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Partial files card" }]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unchanged retry after a lost reply makes no second item, attaches, or wake", async () => {
    const { dir, seen, argsFile, stub, board } = await stagedBoard();
    try {
      let loseReply = true;
      const fetchFn = (async (url: string, init?: RequestInit) => {
        const response = await realFetch(`http://127.0.0.1:${board.port}${String(url)}`, init);
        if (loseReply) {
          loseReply = false;
          throw new TypeError("reply lost");
        }
        return response;
      }) as typeof fetch;
      const world = stagedWorld(fetchFn);
      world.title.value = "Retry files card";
      pasteFiles(world, [textFile("retry.txt"), imageFile("retry.png")]);
      submit(world);
      await waitFor(() => world.error.textContent.includes("not reachable"), "lost reply error");
      // The server finished the whole save, attaches and wake included, before the reply.
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Retry files card" }]);
      const beforeBlocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blockIndexes(beforeBlocks, isAdd)).toHaveLength(1);
      expect(blockIndexes(beforeBlocks, isComment)).toHaveLength(2);
      expect(blockIndexes(beforeBlocks, isWake)).toHaveLength(1);

      submit(world);
      await waitFor(() => world.saved.length === 1, "saved notice");
      expect(world.saved).toEqual(["Saved for Chief. Chief has been woken."]);

      const afterBlocks = argBlocks(await readFile(argsFile, "utf8"));
      expect(blockIndexes(afterBlocks, isAdd)).toHaveLength(1);
      expect(blockIndexes(afterBlocks, isComment)).toHaveLength(2);
      expect(blockIndexes(afterBlocks, isWake)).toHaveLength(1);
      expect(seen).toEqual([{ bot: "Chief", number: 777, title: "Retry files card" }]);
    } finally {
      stub.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
