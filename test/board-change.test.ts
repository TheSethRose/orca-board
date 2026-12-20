import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeItem } from "../src/board";
import {
  BOARD_CHANGE_MARKER,
  BoardChangeValidationError,
  boardChangeFingerprint,
  boardChangeInstruction,
  boardChangeRecipient,
  buildBoardChangeWake,
  cliStatusFor,
  MAX_WAIT_NOTE_LENGTH,
  type PendingBoardChange,
  parseBoardChangeInput,
  resolvePendingOnDetail,
  resolvePendingOnItem,
} from "../src/board-change";
import { wakeBoardChange } from "../src/new-card";

// ---------------------------------------------------------------------------
// Unit tests for the request shape, fingerprint, and resolution rules.
// ---------------------------------------------------------------------------

describe("parseBoardChangeInput", () => {
  test("reads a waiting move with its note", () => {
    expect(
      parseBoardChangeInput({ expectedVersion: 3, status: "waiting", note: "  CI on the PR  " }),
    ).toEqual({
      expectedVersion: 3,
      status: "waiting",
      bot: null,
      note: "CI on the PR",
      reason: null,
    });
  });

  test("reads a cancel with its reason, and a bot change", () => {
    expect(
      parseBoardChangeInput({ expectedVersion: 1, status: "canceled", reason: "Dropped" }),
    ).toEqual({
      expectedVersion: 1,
      status: "canceled",
      bot: null,
      note: null,
      reason: "Dropped",
    });
    expect(parseBoardChangeInput({ expectedVersion: 2, bot: " Nova " })).toEqual({
      expectedVersion: 2,
      status: null,
      bot: "Nova",
      note: null,
      reason: null,
    });
  });

  test("accepts CLI status spellings and cancelled", () => {
    expect(parseBoardChangeInput({ expectedVersion: 1, status: "in-progress" }).status).toBe(
      "in_progress",
    );
    expect(parseBoardChangeInput({ expectedVersion: 1, status: "needs-you" }).status).toBe(
      "needs_you",
    );
    expect(
      parseBoardChangeInput({ expectedVersion: 1, status: "cancelled", reason: "x" }).status,
    ).toBe("canceled");
  });

  test("refuses a waiting move without a note and a cancel without a reason", () => {
    expect(() => parseBoardChangeInput({ expectedVersion: 1, status: "waiting" })).toThrow(
      BoardChangeValidationError,
    );
    expect(() =>
      parseBoardChangeInput({ expectedVersion: 1, status: "waiting", note: "   " }),
    ).toThrow(BoardChangeValidationError);
    expect(() => parseBoardChangeInput({ expectedVersion: 1, status: "canceled" })).toThrow(
      BoardChangeValidationError,
    );
  });

  test("refuses a note or reason that does not belong to the target", () => {
    expect(() =>
      parseBoardChangeInput({ expectedVersion: 1, status: "planned", note: "nope" }),
    ).toThrow(BoardChangeValidationError);
    expect(() =>
      parseBoardChangeInput({ expectedVersion: 1, status: "done", reason: "nope" }),
    ).toThrow(BoardChangeValidationError);
    expect(() => parseBoardChangeInput({ expectedVersion: 1, bot: "Nova", note: "nope" })).toThrow(
      BoardChangeValidationError,
    );
  });

  test("refuses both targets, no target, and an unknown status", () => {
    expect(() =>
      parseBoardChangeInput({ expectedVersion: 1, status: "done", bot: "Nova" }),
    ).toThrow(BoardChangeValidationError);
    expect(() => parseBoardChangeInput({ expectedVersion: 1 })).toThrow(BoardChangeValidationError);
    expect(() => parseBoardChangeInput({ expectedVersion: 1, status: "bogus" })).toThrow(
      BoardChangeValidationError,
    );
    expect(() => parseBoardChangeInput({ expectedVersion: 1, status: 42 })).toThrow(
      BoardChangeValidationError,
    );
  });

  test("refuses a missing or invalid expected version", () => {
    for (const expectedVersion of [undefined, null, 0, -1, 1.5, "3", Number.NaN]) {
      expect(() => parseBoardChangeInput({ expectedVersion, status: "done" })).toThrow(
        BoardChangeValidationError,
      );
    }
  });

  test("refuses an over-long wait note", () => {
    expect(() =>
      parseBoardChangeInput({
        expectedVersion: 1,
        status: "waiting",
        note: "x".repeat(MAX_WAIT_NOTE_LENGTH + 1),
      }),
    ).toThrow(BoardChangeValidationError);
  });

  test("refuses non-object bodies", () => {
    for (const body of [null, undefined, "nope", 42, []]) {
      expect(() => parseBoardChangeInput(body)).toThrow(BoardChangeValidationError);
    }
  });
});

describe("status spellings, fingerprint, and recipient", () => {
  test("maps board statuses to CLI status spellings", () => {
    expect(cliStatusFor("in_progress")).toBe("in-progress");
    expect(cliStatusFor("needs_you")).toBe("needs-you");
    expect(cliStatusFor("canceled")).toBe("canceled");
    expect(cliStatusFor("waiting")).toBe("waiting");
  });

  test("the same change fingerprints the same, a different change does not", () => {
    const base = {
      itemId: "itm_x",
      expectedVersion: 3,
      status: "waiting" as const,
      bot: null,
      note: "CI",
      reason: null,
    };
    expect(boardChangeFingerprint(base)).toBe(boardChangeFingerprint({ ...base }));
    expect(boardChangeFingerprint(base)).not.toBe(
      boardChangeFingerprint({ ...base, note: "Other" }),
    );
    expect(boardChangeFingerprint(base)).not.toBe(
      boardChangeFingerprint({ ...base, expectedVersion: 4 }),
    );
    expect(boardChangeFingerprint(base)).not.toBe(
      boardChangeFingerprint({ ...base, status: "planned" as const, note: null }),
    );
  });

  test("the owner is the recipient, Chief only when no owner resolves", () => {
    expect(boardChangeRecipient("Atlas")).toEqual({ routedTo: "Atlas", fallbackToChief: false });
    for (const owner of ["", "unknown", "You"]) {
      expect(boardChangeRecipient(owner)).toEqual({ routedTo: "Chief", fallbackToChief: true });
    }
  });
});

const pending = (over: Partial<PendingBoardChange> = {}): PendingBoardChange => ({
  itemId: "itm_x",
  number: 9,
  title: "Card",
  owner: "Atlas",
  routedTo: "Atlas",
  fallbackToChief: false,
  expectedVersion: 3,
  targetStatus: "waiting",
  targetBot: null,
  note: "CI",
  reason: null,
  state: "pending",
  requestedAt: 1_000,
  expiresAt: 2_000,
  woken: true,
  fingerprint: "fp",
  ...over,
});

describe("pending resolution", () => {
  test("a detail read past the expected version at the target applied the change", () => {
    expect(
      resolvePendingOnDetail(pending(), { status: "waiting", owner: "Atlas", version: 4 }),
    ).toBe("applied");
    expect(
      resolvePendingOnDetail(pending({ targetStatus: null, targetBot: "Nova", note: null }), {
        status: "planned",
        owner: "Nova",
        version: 4,
      }),
    ).toBe("applied");
  });

  test("a detail read past the expected version off the target superseded it", () => {
    expect(
      resolvePendingOnDetail(pending(), { status: "in_progress", owner: "Atlas", version: 4 }),
    ).toBe("superseded");
  });

  test("an unchanged or unreadable version settles nothing", () => {
    expect(
      resolvePendingOnDetail(pending(), { status: "waiting", owner: "Atlas", version: 3 }),
    ).toBeNull();
    expect(
      resolvePendingOnDetail(pending(), { status: "waiting", owner: "Atlas", version: null }),
    ).toBeNull();
  });

  test("a board load at the target resolves only once its version passes too", () => {
    expect(resolvePendingOnItem(pending(), { status: "waiting", owner: "Atlas" })).toBe("applied");
    expect(resolvePendingOnItem(pending(), { status: "waiting", owner: "Atlas", version: 4 })).toBe(
      "applied",
    );
    expect(
      resolvePendingOnItem(pending(), { status: "waiting", owner: "Atlas", version: 3 }),
    ).toBeNull();
    expect(resolvePendingOnItem(pending(), { status: "planned", owner: "Atlas" })).toBeNull();
  });
});

describe("wake payload", () => {
  test("carries the marker, target, version, and note, with the set command as instruction", () => {
    const payload = buildBoardChangeWake(pending()) as {
      bot: string;
      boardChange: Record<string, unknown>;
    };
    expect(payload.bot).toBe("Atlas");
    expect(payload.boardChange.marker).toBe(BOARD_CHANGE_MARKER);
    expect(payload.boardChange.itemId).toBe("itm_x");
    expect(payload.boardChange.expectedVersion).toBe(3);
    expect(payload.boardChange.targetStatus).toBe("waiting");
    expect(payload.boardChange.note).toBe("CI");
    expect(payload.boardChange.instruction).toContain("bot item set --id itm_x");
    expect(payload.boardChange.instruction).toContain("--expected-version 3");
    expect(payload.boardChange.instruction).toContain("Do not add --force");
    expect("targetBot" in payload.boardChange).toBe(false);
  });

  test("a bot change carries the reassign command and no status", () => {
    const change = pending({
      targetStatus: null,
      targetBot: "Nova",
      note: null,
    });
    const payload = buildBoardChangeWake(change) as { boardChange: Record<string, unknown> };
    expect(payload.boardChange.targetBot).toBe("Nova");
    expect("targetStatus" in payload.boardChange).toBe(false);
    expect(boardChangeInstruction(change)).toContain("bot item reassign --id itm_x --to bot:Nova");
  });

  test("wakeBoardChange POSTs the payload and fails quietly", async () => {
    const seen: unknown[] = [];
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null));
        return new Response(null, { status: 200 });
      },
    });
    try {
      const payload = buildBoardChangeWake(pending());
      expect(
        await wakeBoardChange({ url: `http://127.0.0.1:${stub.port}/fake-wake`, payload }),
      ).toBe(true);
      expect(seen).toEqual([payload]);
    } finally {
      stub.stop(true);
    }
    const failing = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("no", { status: 500 }),
    });
    try {
      expect(
        await wakeBoardChange({
          url: `http://127.0.0.1:${failing.port}/fake-wake`,
          payload: buildBoardChangeWake(pending()),
        }),
      ).toBe(false);
    } finally {
      failing.stop(true);
    }
  });
});

describe("list item version", () => {
  test("normalizeItem carries a usable list version and omits an unusable one", () => {
    const base = { uid: "itm_v", status: "planned", owner: { name: "Atlas" } };
    expect(normalizeItem({ ...base, version: 7 })?.version).toBe(7);
    expect("version" in (normalizeItem(base) ?? {})).toBe(false);
    expect("version" in (normalizeItem({ ...base, version: "7" }) ?? {})).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Real HTTP route tests against a stubbed CLI and a stubbed wake receiver.
// Nothing here reaches a real item or a real wake: the CLI is a shell script
// reading state files in a temp dir, and the wake URL file points at a local
// stub the test owns.
// ---------------------------------------------------------------------------

interface Board {
  port: number;
  stop: () => void;
}

async function startBoard(env: Record<string, string>, portBase: number): Promise<Board> {
  const port = portBase + Math.floor(Math.random() * 1_000);
  const proc = Bun.spawn(["bun", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), ORCA_BOARD_FIXTURE: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("orca-board on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return { port, stop: () => proc.kill() };
}

function httpRequest(
  port: number,
  method: string,
  path: string,
  body: string | undefined,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

type RawItem = Record<string, unknown>;

function rawItem(item: {
  uid: string;
  number: number;
  title: string;
  status: string;
  ownerName?: string;
  version?: number;
}): RawItem {
  return {
    uid: item.uid,
    number: item.number,
    title: item.title,
    status: item.status,
    ...(item.version !== undefined ? { version: item.version } : {}),
    owner: item.ownerName === undefined ? {} : { name: item.ownerName },
    links: [],
    lastActivityAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    createdAt: 1_699_000_000_000,
    closedAt: null,
  };
}

describe("POST /api/items/:uid/board-change with a stubbed CLI and wake", () => {
  let dir = "";
  let board: Board;
  let wakeStub: ReturnType<typeof Bun.serve>;
  type WakePayload = {
    bot: string;
    number: number;
    title: string;
    boardChange: Record<string, unknown>;
  };
  const wakes: WakePayload[] = [];
  let wakeFails = false;
  const states = new Map<string, RawItem>();
  const detailFile = (uid: string) => join(dir, `detail-${uid}.json`);
  const listFile = () => join(dir, "list.json");

  async function writeState() {
    for (const [uid, raw] of states) {
      await writeFile(
        detailFile(uid),
        JSON.stringify({ ok: true, result: { item: raw, events: [] } }),
      );
    }
    await writeFile(
      listFile(),
      JSON.stringify({ ok: true, result: { items: [...states.values()], nextCursor: null } }),
    );
  }

  async function setItem(uid: string, raw: RawItem) {
    states.set(uid, raw);
    await writeState();
  }

  function postChange(
    uid: string,
    body: unknown,
    opts: { host?: string; origin?: string; contentType?: string; targetPort?: number } = {},
  ): Promise<{ status: number; body: string }> {
    const port = opts.targetPort ?? board.port;
    const host = opts.host ?? `127.0.0.1:${port}`;
    return httpRequest(port, "POST", `/api/items/${uid}/board-change`, JSON.stringify(body), {
      host,
      "content-type": opts.contentType ?? "application/json",
      ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
    });
  }

  async function getItems(targetPort?: number) {
    const port = targetPort ?? board.port;
    const res = await httpRequest(port, "GET", "/api/items", undefined, {
      host: `127.0.0.1:${port}`,
    });
    expect(res.status).toBe(200);
    return JSON.parse(res.body) as {
      ok: boolean;
      items: { id: string; status: string; owner: string }[];
      pendingBoardChanges?: {
        itemId: string;
        targetStatus: string | null;
        targetBot: string | null;
      }[];
    };
  }

  const pendingFor = (body: { pendingBoardChanges?: unknown[] }, uid: string) =>
    (body.pendingBoardChanges ?? []).find(
      (entry) => (entry as { itemId: string }).itemId === uid,
    ) as { state: string; targetStatus: string | null } | undefined;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "orca-board-change-"));
    wakeStub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        wakes.push((await req.json().catch(() => null)) as WakePayload);
        return new Response(null, { status: wakeFails ? 500 : 200 });
      },
    });
    states.set(
      "itm_move1",
      rawItem({
        uid: "itm_move1",
        number: 42,
        title: "Move me",
        status: "planned",
        ownerName: "Atlas",
        version: 3,
      }),
    );
    states.set(
      "itm_move2",
      rawItem({
        uid: "itm_move2",
        number: 43,
        title: "Reassign me",
        status: "planned",
        ownerName: "Atlas",
        version: 2,
      }),
    );
    states.set(
      "itm_move3",
      rawItem({
        uid: "itm_move3",
        number: 44,
        title: "No version",
        status: "waiting",
        ownerName: "Nova",
      }),
    );
    states.set(
      "itm_move4",
      rawItem({
        uid: "itm_move4",
        number: 45,
        title: "No owner card",
        status: "planned",
        version: 1,
      }),
    );
    await writeState();
    const botsFile = join(dir, "bots.json");
    await writeFile(
      botsFile,
      JSON.stringify({
        ok: true,
        result: { bots: [{ name: "Atlas" }, { name: "Chief" }, { name: "Nova" }] },
      }),
    );
    const cli = join(dir, "fake-orca");
    await writeFile(
      cli,
      [
        "#!/bin/sh",
        'case " $* " in',
        '  *"bot work list"*)',
        `    printf '%s\\n' '{"ok":true,"result":{"items":[]}}'`,
        "    ;;",
        '  *"item show"*)',
        '    case " $* " in',
        ...[...states.keys()].map((uid) => `      *${uid}*) cat '${detailFile(uid)}' ;;`),
        `      *) printf '%s\\n' '{"ok":false,"error":{"code":"not_found","message":"No such item."}}' ;;`,
        "    esac",
        "    ;;",
        '  *"item list"*)',
        `    cat '${listFile()}'`,
        "    ;;",
        '  *"bot list"*)',
        `    cat '${botsFile}'`,
        "    ;;",
        "  *)",
        `    printf '%s\\n' '{"ok":true,"result":{"items":[]}}'`,
        "    ;;",
        "esac",
        "",
      ].join("\n"),
    );
    await chmod(cli, 0o755);
    const wakeFile = join(dir, "wake-url");
    await writeFile(wakeFile, `http://127.0.0.1:${wakeStub.port}/fake-wake\n`);
    board = await startBoard({ ORCA_CLI: cli, ORCA_BOARD_WAKE_URL_FILE: wakeFile }, 47_000);
  });

  afterAll(async () => {
    board.stop();
    wakeStub.stop(true);
    await rm(dir, { recursive: true, force: true });
  });

  test("a status change wakes the owner once, stays pending, then clears on the next board load", async () => {
    const ask = { expectedVersion: 3, status: "waiting", note: "CI on the PR" };
    const res = await postChange("itm_move1", ask);
    expect(res.status).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.state).toBe("pending");
    expect(body.currentVersion).toBe(3);
    expect(body.pending).toMatchObject({
      itemId: "itm_move1",
      number: 42,
      owner: "Atlas",
      routedTo: "Atlas",
      fallbackToChief: false,
      expectedVersion: 3,
      targetStatus: "waiting",
      targetBot: null,
      note: "CI on the PR",
      reason: null,
      state: "pending",
      woken: true,
    });
    expect(body.pending.expiresAt).toBeGreaterThan(body.pending.requestedAt);
    expect("fingerprint" in body.pending).toBe(false);

    expect(wakes).toHaveLength(1);
    const wake = wakes[0] as WakePayload;
    expect(wake.bot).toBe("Atlas");
    expect(wake.number).toBe(42);
    expect(wake.title).toBe("Move me");
    expect(wake.boardChange).toMatchObject({
      marker: BOARD_CHANGE_MARKER,
      itemId: "itm_move1",
      number: 42,
      owner: "Atlas",
      routedTo: "Atlas",
      expectedVersion: 3,
      targetStatus: "waiting",
      note: "CI on the PR",
    });
    expect(wake.boardChange.instruction).toContain("--expected-version 3");
    expect(res.body).not.toContain("fake-wake");

    // The board still shows the old state, with this change pending.
    const listed = await getItems();
    expect(listed.items.find((item) => item.id === "itm_move1")?.status).toBe("planned");
    expect(pendingFor(listed, "itm_move1")).toMatchObject({
      state: "pending",
      targetStatus: "waiting",
    });

    // A retry of the same change (the lost-reply case) sends no second wake.
    const retry = await postChange("itm_move1", ask);
    expect(retry.status).toBe(202);
    expect(JSON.parse(retry.body).pending.requestedAt).toBe(body.pending.requestedAt);
    expect(wakes).toHaveLength(1);

    // The owning bot applies it: the next fresh board load shows Waiting at
    // version 4, and the pending record clears.
    await setItem(
      "itm_move1",
      rawItem({
        uid: "itm_move1",
        number: 42,
        title: "Move me",
        status: "waiting",
        ownerName: "Atlas",
        version: 4,
      }),
    );
    await Bun.sleep(5_200);
    const after = await getItems();
    expect(after.items.find((item) => item.id === "itm_move1")?.status).toBe("waiting");
    expect(pendingFor(after, "itm_move1")).toBeUndefined();
    expect(wakes).toHaveLength(1);

    // The same ask again now meets the card already in the target state.
    const again = await postChange("itm_move1", ask);
    expect(again.status).toBe(409);
    expect(JSON.parse(again.body)).toMatchObject({ ok: false, code: "already_in_target" });
    expect(wakes).toHaveLength(1);
  }, 20_000);

  test("waiting needs a note and canceled needs a reason, and a cancel wakes with its reason", async () => {
    const noNote = await postChange("itm_move1", { expectedVersion: 4, status: "waiting" });
    expect(noNote.status).toBe(400);
    const noReason = await postChange("itm_move1", { expectedVersion: 4, status: "canceled" });
    expect(noReason.status).toBe(400);
    const wrongField = await postChange("itm_move1", {
      expectedVersion: 4,
      status: "canceled",
      note: "not a reason",
    });
    expect(wrongField.status).toBe(400);
    expect(wakes).toHaveLength(1);

    const cancel = await postChange("itm_move1", {
      expectedVersion: 4,
      status: "canceled",
      reason: "Dropped by Seth",
    });
    expect(cancel.status).toBe(202);
    expect(JSON.parse(cancel.body).pending).toMatchObject({
      targetStatus: "canceled",
      reason: "Dropped by Seth",
      note: null,
    });
    expect(wakes).toHaveLength(2);
    expect(wakes[1]?.boardChange).toMatchObject({
      targetStatus: "canceled",
      reason: "Dropped by Seth",
    });

    await setItem(
      "itm_move1",
      rawItem({
        uid: "itm_move1",
        number: 42,
        title: "Move me",
        status: "canceled",
        ownerName: "Atlas",
        version: 5,
      }),
    );
    // A fresh request settles the pending record on its detail read.
    const settled = await postChange("itm_move1", { expectedVersion: 5, status: "planned" });
    expect(settled.status).toBe(202);
    expect(pendingFor(await getItems(), "itm_move1")).toMatchObject({ targetStatus: "planned" });
    await setItem(
      "itm_move1",
      rawItem({
        uid: "itm_move1",
        number: 42,
        title: "Move me",
        status: "planned",
        ownerName: "Atlas",
        version: 6,
      }),
    );
    const done = await postChange("itm_move1", { expectedVersion: 6, status: "planned" });
    expect(JSON.parse(done.body).code).toBe("already_in_target");
  });

  test("a reassign wakes the current owner, refuses a second target while pending, then supersedes", async () => {
    const before = wakes.length;
    const res = await postChange("itm_move2", { expectedVersion: 2, bot: "NOVA" });
    expect(res.status).toBe(202);
    expect(JSON.parse(res.body).pending).toMatchObject({
      owner: "Atlas",
      routedTo: "Atlas",
      targetBot: "Nova",
      targetStatus: null,
    });
    expect(wakes).toHaveLength(before + 1);
    expect(wakes[wakes.length - 1]?.boardChange).toMatchObject({ targetBot: "Nova" });
    expect(wakes[wakes.length - 1]?.boardChange?.instruction).toContain(
      "bot item reassign --id itm_move2 --to bot:Nova --expected-version 2",
    );

    const other = await postChange("itm_move2", { expectedVersion: 2, status: "done" });
    expect(other.status).toBe(409);
    const otherBody = JSON.parse(other.body);
    expect(otherBody.code).toBe("pending_conflict");
    expect(otherBody.pending).toMatchObject({ itemId: "itm_move2", targetBot: "Nova" });
    expect(wakes).toHaveLength(before + 1);

    const retry = await postChange("itm_move2", { expectedVersion: 2, bot: "Nova" });
    expect(retry.status).toBe(202);
    expect(JSON.parse(retry.body).pending.requestedAt).toBe(
      JSON.parse(res.body).pending.requestedAt,
    );
    expect(wakes).toHaveLength(before + 1);

    // Someone else moves the card first: the pending change is superseded,
    // and the stale ask meets the version conflict with current evidence.
    await setItem(
      "itm_move2",
      rawItem({
        uid: "itm_move2",
        number: 43,
        title: "Reassign me",
        status: "in_progress",
        ownerName: "Atlas",
        version: 3,
      }),
    );
    const stale = await postChange("itm_move2", { expectedVersion: 2, bot: "Nova" });
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body)).toMatchObject({
      ok: false,
      code: "version_conflict",
      currentVersion: 3,
      currentStatus: "in_progress",
    });
    expect(wakes).toHaveLength(before + 1);

    const fresh = await postChange("itm_move2", { expectedVersion: 3, bot: "Nova" });
    expect(fresh.status).toBe(202);
    expect(wakes).toHaveLength(before + 2);

    await setItem(
      "itm_move2",
      rawItem({
        uid: "itm_move2",
        number: 43,
        title: "Reassign me",
        status: "in_progress",
        ownerName: "Nova",
        version: 4,
      }),
    );
    const landed = await postChange("itm_move2", { expectedVersion: 4, bot: "Nova" });
    expect(JSON.parse(landed.body).code).toBe("already_in_target");
  });

  test("already-in-target and a behind version refuse with no wake", async () => {
    const before = wakes.length;
    const sameStatus = await postChange("itm_move2", { expectedVersion: 4, status: "in_progress" });
    expect(sameStatus.status).toBe(409);
    expect(JSON.parse(sameStatus.body).code).toBe("already_in_target");
    const stale = await postChange("itm_move2", { expectedVersion: 2, status: "planned" });
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body)).toMatchObject({ code: "version_conflict", currentVersion: 4 });
    expect(wakes).toHaveLength(before);
  });

  test("unknown status, unknown bot, and bad combos refuse with no wake", async () => {
    const before = wakes.length;
    expect((await postChange("itm_move2", { expectedVersion: 4, status: "bogus" })).status).toBe(
      400,
    );
    const unknownBot = await postChange("itm_move2", { expectedVersion: 4, bot: "Nope" });
    expect(unknownBot.status).toBe(400);
    expect(JSON.parse(unknownBot.body).error).toBe("That bot is not available.");
    expect(
      (await postChange("itm_move2", { expectedVersion: 4, status: "planned", bot: "Nova" }))
        .status,
    ).toBe(400);
    expect((await postChange("itm_move2", { status: "planned" })).status).toBe(400);
    expect(wakes).toHaveLength(before);
  });

  test("a card whose version cannot be read refuses with no wake", async () => {
    const before = wakes.length;
    const res = await postChange("itm_move3", { expectedVersion: 1, status: "planned" });
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ code: "version_unknown", currentVersion: null });
    expect(wakes).toHaveLength(before);
  });

  test("an unknown item is not found, and the shared write guards still hold", async () => {
    const before = wakes.length;
    expect((await postChange("itm_nope", { expectedVersion: 1, status: "planned" })).status).toBe(
      404,
    );
    const foreign = await postChange(
      "itm_move2",
      { expectedVersion: 4, status: "planned" },
      { origin: "https://evil.example" },
    );
    expect(foreign.status).toBe(403);
    const evilHost = await postChange(
      "itm_move2",
      { expectedVersion: 4, status: "planned" },
      { host: `evil.example:${board.port}` },
    );
    expect(evilHost.status).toBe(403);
    const plain = await postChange(
      "itm_move2",
      { expectedVersion: 4, status: "planned" },
      { contentType: "text/plain" },
    );
    expect(plain.status).toBe(415);
    // The Tailscale origin passes the guard: an invalid change then fails as
    // a 400 for its own reason, not as a 403.
    const tailHost = "seths-m3-pro.tail2921d0.ts.net:4317";
    const tailOk = await postChange(
      "itm_move2",
      { expectedVersion: 4, status: "waiting" },
      { host: tailHost, origin: `https://${tailHost}` },
    );
    expect(tailOk.status).toBe(400);
    expect(wakes).toHaveLength(before);
  });

  test("no resolvable owner falls back to Chief and says so", async () => {
    const before = wakes.length;
    const res = await postChange("itm_move4", { expectedVersion: 1, status: "done" });
    expect(res.status).toBe(202);
    expect(JSON.parse(res.body).pending).toMatchObject({
      owner: "unknown",
      routedTo: "Chief",
      fallbackToChief: true,
    });
    expect(wakes).toHaveLength(before + 1);
    expect(wakes[wakes.length - 1]).toMatchObject({
      bot: "Chief",
      boardChange: { owner: "unknown", routedTo: "Chief", fallbackToChief: true },
    });
    await setItem(
      "itm_move4",
      rawItem({ uid: "itm_move4", number: 45, title: "No owner card", status: "done", version: 2 }),
    );
    const settled = await postChange("itm_move4", { expectedVersion: 2, status: "planned" });
    expect(settled.status).toBe(202);
  });

  test("a failing wake POST still leaves the change pending and unapplied", async () => {
    await setItem(
      "itm_move4",
      rawItem({
        uid: "itm_move4",
        number: 45,
        title: "No owner card",
        status: "planned",
        version: 3,
      }),
    );
    const settledFirst = await postChange("itm_move4", { expectedVersion: 3, status: "done" });
    // The done ask above settles the earlier pending record on its detail
    // read; this fresh ask is the one whose wake will fail below.
    expect(settledFirst.status).toBe(202);
    await setItem(
      "itm_move4",
      rawItem({ uid: "itm_move4", number: 45, title: "No owner card", status: "done", version: 4 }),
    );
    const settleAgain = await postChange("itm_move4", { expectedVersion: 4, status: "planned" });
    expect(settleAgain.status).toBe(202);

    wakeFails = true;
    try {
      await setItem(
        "itm_move4",
        rawItem({
          uid: "itm_move4",
          number: 45,
          title: "No owner card",
          status: "planned",
          version: 5,
        }),
      );
      const clearIt = await postChange("itm_move4", { expectedVersion: 5, status: "done" });
      expect(clearIt.status).toBe(202);
      expect(JSON.parse(clearIt.body).pending.woken).toBe(false);
      const attempts = wakes.length;
      const retry = await postChange("itm_move4", { expectedVersion: 5, status: "done" });
      expect(retry.status).toBe(202);
      expect(wakes).toHaveLength(attempts);
    } finally {
      wakeFails = false;
    }
  });

  test("a missing wake file leaves the change pending with woken false, like a save", async () => {
    const other = await startBoard(
      { ORCA_CLI: join(dir, "fake-orca"), ORCA_BOARD_WAKE_URL_FILE: join(dir, "missing-wake-url") },
      49_000,
    );
    try {
      const before = wakes.length;
      const res = await postChange(
        "itm_move2",
        { expectedVersion: 4, status: "planned" },
        { targetPort: other.port },
      );
      expect(res.status).toBe(202);
      expect(JSON.parse(res.body).pending.woken).toBe(false);
      expect(wakes).toHaveLength(before);
    } finally {
      other.stop();
    }
  });
});

describe("board-change in fixture mode", () => {
  let board: Board;
  let wakeStub: ReturnType<typeof Bun.serve>;
  let hits = 0;

  function postChange(uid: string, body: unknown): Promise<{ status: number; body: string }> {
    return httpRequest(board.port, "POST", `/api/items/${uid}/board-change`, JSON.stringify(body), {
      host: `127.0.0.1:${board.port}`,
      "content-type": "application/json",
    });
  }

  beforeAll(async () => {
    wakeStub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        hits++;
        return new Response(null, { status: 200 });
      },
    });
    const dir = await mkdtemp(join(tmpdir(), "orca-board-change-fix-"));
    const wakeFile = join(dir, "wake-url");
    await writeFile(wakeFile, `http://127.0.0.1:${wakeStub.port}/fake-wake\n`);
    board = await startBoard(
      { ORCA_BOARD_FIXTURE: "fixtures/items.json", ORCA_BOARD_WAKE_URL_FILE: wakeFile },
      48_000,
    );
  });

  afterAll(() => {
    board.stop();
    wakeStub.stop(true);
  });

  test("fixture detail itm_101 (Atlas in the fixture data as atlas, version 6) drives conflict, pending, and dedupe with no wake", async () => {
    const stale = await postChange("itm_101", { expectedVersion: 5, status: "in_progress" });
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body)).toMatchObject({ code: "version_conflict", currentVersion: 6 });

    const noNote = await postChange("itm_101", { expectedVersion: 6, status: "waiting" });
    expect(noNote.status).toBe(400);

    const ask = { expectedVersion: 6, status: "in_progress" };
    const res = await postChange("itm_101", ask);
    expect(res.status).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.pending).toMatchObject({
      itemId: "itm_101",
      owner: "atlas",
      routedTo: "atlas",
      fallbackToChief: false,
      targetStatus: "in_progress",
      woken: false,
    });
    expect(hits).toBe(0);

    const listed = await httpRequest(board.port, "GET", "/api/items", undefined, {
      host: `127.0.0.1:${board.port}`,
    });
    const parsed = JSON.parse(listed.body) as {
      pendingBoardChanges?: { itemId: string }[];
    };
    expect(parsed.pendingBoardChanges?.map((entry) => entry.itemId)).toContain("itm_101");

    const retry = await postChange("itm_101", ask);
    expect(retry.status).toBe(202);
    expect(JSON.parse(retry.body).pending.requestedAt).toBe(body.pending.requestedAt);

    const other = await postChange("itm_101", { expectedVersion: 6, status: "planned" });
    expect(other.status).toBe(409);
    expect(JSON.parse(other.body).code).toBe("pending_conflict");
    expect(hits).toBe(0);
  });

  test("an unknown fixture item is not found", async () => {
    const res = await postChange("itm_nope", { expectedVersion: 1, status: "planned" });
    expect(res.status).toBe(404);
    expect(hits).toBe(0);
  });
});
