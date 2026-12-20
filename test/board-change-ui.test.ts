import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PendingBoardChangeSummary } from "../src/board";
import { clickEvent, FakeDocument, type FakeElement, findByClass } from "./fake-dom";

// The real board-change controls (src/client/board-change.ts) driven through
// the repo's fake DOM with a stubbed fetch: no server, no wake, no real item.
// Limits, stated plainly: the fake DOM has no layout, so the phone-width
// checks assert the rendered structure (both fields and the prompt present,
// stacked by class) plus the stacking rules in the stylesheet, not measured
// pixels. The live behaviour at 390px is covered by fixture screenshots.

const globals = globalThis as { document?: unknown };
const previousDocument = globals.document;
const doc = new FakeDocument();
globals.document = doc;

const {
  boardChangeBody,
  boardChangeConflictMessage,
  boardChangeDropTarget,
  clearBoardChangeState,
  pendingLabel,
  renderBoardChangeControls,
  setPendingBoardChanges,
  validateBoardChangePrompt,
} = await import("../src/client/board-change");
type BoardChangeControls = ReturnType<typeof renderBoardChangeControls>;

afterAll(() => {
  globals.document = previousDocument;
});

beforeEach(() => {
  clearBoardChangeState();
});

const pending = (
  overrides: Partial<PendingBoardChangeSummary> = {},
): PendingBoardChangeSummary => ({
  itemId: "itm_move",
  number: 17,
  title: "Move me",
  owner: "atlas",
  routedTo: "atlas",
  fallbackToChief: false,
  expectedVersion: 3,
  targetStatus: "waiting",
  targetBot: null,
  note: "CI running",
  reason: null,
  state: "pending",
  requestedAt: 1_000,
  expiresAt: 601_000,
  woken: true,
  ...overrides,
});

interface SentCall {
  url: string;
  method: string;
  body: Record<string, unknown>;
}

function stubFetch(reply: (body: Record<string, unknown>) => { status: number; body: unknown }) {
  const calls: SentCall[] = [];
  const fetchFn = (async (url: unknown, init?: { method?: string; body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    calls.push({ url: String(url), method: init?.method ?? "GET", body });
    const { status, body: replyBody } = reply(body);
    return { status, json: async () => replyBody } as Response;
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const accepted = (overrides: Partial<PendingBoardChangeSummary> = {}) => ({
  status: 202,
  body: {
    ok: true,
    state: "pending",
    pending: pending(overrides),
    currentVersion: 3,
    currentStatus: "in_progress",
    currentOwner: "atlas",
  },
});

function setup(
  reply: (body: Record<string, unknown>) => { status: number; body: unknown },
  overrides: { version?: number | null; status?: string; owner?: string } = {},
) {
  const { calls, fetchFn } = stubFetch(reply);
  let versionReads = 0;
  let pended = 0;
  const controls: BoardChangeControls = renderBoardChangeControls({
    subject: {
      id: "itm_move",
      status: (overrides.status ?? "in_progress") as "in_progress",
      owner: overrides.owner ?? "atlas",
      version: 3,
    },
    bots: ["atlas", "nova", "quill"],
    resolveVersion: async () => {
      versionReads += 1;
      return overrides.version === undefined ? 3 : overrides.version;
    },
    fetchFn,
    onPending: () => {
      pended += 1;
    },
  });
  const root = controls.root as unknown as FakeElement;
  return {
    controls,
    root,
    calls,
    versionReads: () => versionReads,
    pended: () => pended,
    statusSelect: () =>
      findByClass(root, "board-change-status") as unknown as FakeElement & { value: string },
    ownerSelect: () =>
      findByClass(root, "board-change-owner") as unknown as FakeElement & { value: string },
    prompt: () => findByClass(root, "board-change-prompt") as unknown as FakeElement,
    promptText: () =>
      findByClass(root, "board-change-prompt-text") as unknown as FakeElement & { value: string },
    promptError: () => findByClass(root, "board-change-error") as unknown as FakeElement,
    promptLabel: () => findByClass(root, "board-change-prompt-label") as unknown as FakeElement,
    pendingLine: () => findByClass(root, "board-change-pending") as unknown as FakeElement,
    feedback: () => findByClass(root, "board-change-feedback") as unknown as FakeElement,
  };
}

const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const fire = (element: FakeElement, type: string) =>
  element.dispatchEvent({
    type,
    preventDefault() {},
    stopPropagation() {},
  });

describe("board-change prompt rules", () => {
  test("Waiting needs a trimmed note of at most 200 characters", () => {
    const target = { kind: "status", status: "waiting" } as const;
    expect(validateBoardChangePrompt(target, "  CI  ")).toEqual({ ok: true, text: "CI" });
    expect(validateBoardChangePrompt(target, "   ").ok).toBe(false);
    expect(validateBoardChangePrompt(target, "x".repeat(201)).ok).toBe(false);
    expect(validateBoardChangePrompt(target, "x".repeat(200)).ok).toBe(true);
  });

  test("Canceled needs a reason; the body carries only its own prompt text", () => {
    const canceled = { kind: "status", status: "canceled" } as const;
    expect(validateBoardChangePrompt(canceled, "").ok).toBe(false);
    expect(boardChangeBody(3, canceled, "Dropped")).toEqual({
      expectedVersion: 3,
      status: "canceled",
      reason: "Dropped",
    });
    expect(boardChangeBody(3, { kind: "status", status: "done" }, null)).toEqual({
      expectedVersion: 3,
      status: "done",
    });
    expect(boardChangeBody(3, { kind: "bot", bot: "nova" }, null)).toEqual({
      expectedVersion: 3,
      bot: "nova",
    });
  });

  test("pending labels name the target status or the target owner", () => {
    expect(pendingLabel(pending())).toBe("Pending: Waiting");
    expect(pendingLabel(pending({ targetStatus: null, targetBot: "Atlas", note: null }))).toBe(
      "Pending: owner Atlas",
    );
  });

  test("a drop on the same column asks for nothing; another column asks for its status", () => {
    const subject = { id: "itm_move", status: "in_progress" as const, owner: "atlas" };
    expect(boardChangeDropTarget(subject, "in_progress")).toBeNull();
    expect(boardChangeDropTarget(subject, "waiting")).toEqual({
      kind: "status",
      status: "waiting",
    });
    expect(boardChangeDropTarget(subject, "bogus")).toBeNull();
  });

  test("conflict lines carry the current status and owner from the reply", () => {
    expect(
      boardChangeConflictMessage({
        ok: false,
        error: "That card changed since you saw it. Refresh the board and try again.",
        code: "version_conflict",
        currentStatus: "planned",
        currentOwner: "nova",
      }),
    ).toBe(
      "That card changed since you saw it. Refresh the board and try again. Current now: Planned, owner nova.",
    );
  });
});

describe("board-change controls", () => {
  test("drag to Waiting without a note is blocked by the prompt, then sends one request", async () => {
    const ui = setup(() => accepted());
    // A drop on Waiting goes through the same entry as the status field.
    expect(ui.controls.requestTarget({ kind: "status", status: "waiting" })).toBe(true);
    expect(ui.prompt().hidden).toBe(false);
    expect(ui.calls).toHaveLength(0);

    // Empty prompt text sends nothing and says so in the prompt.
    ui.promptText().value = "   ";
    fire(ui.prompt(), "submit");
    await flush();
    expect(ui.calls).toHaveLength(0);
    expect(ui.promptError().hidden).toBe(false);
    expect(ui.promptError().textContent).toContain("Write a wait note first.");

    ui.promptText().value = "CI running";
    fire(ui.prompt(), "submit");
    await flush();

    expect(ui.calls).toHaveLength(1);
    expect(ui.calls[0]?.url).toBe("/api/items/itm_move/board-change");
    expect(ui.calls[0]?.method).toBe("POST");
    expect(ui.calls[0]?.body).toEqual({
      expectedVersion: 3,
      status: "waiting",
      note: "CI running",
    });
    expect(ui.versionReads()).toBe(1);
    expect(ui.pended()).toBe(1);
    expect(ui.pendingLine().hidden).toBe(false);
    expect(ui.pendingLine().textContent).toContain("Pending: Waiting");
    // The fields lock while pending; the card status itself was never mutated here.
    expect(ui.statusSelect().disabled).toBe(true);
    expect(ui.ownerSelect().disabled).toBe(true);
  });

  test("canceling the Waiting prompt sends nothing and puts the field back", async () => {
    const ui = setup(() => accepted());
    ui.controls.requestTarget({ kind: "status", status: "waiting" });
    expect(ui.prompt().hidden).toBe(false);
    const cancel = findByClass(ui.root, "board-change-cancel") as unknown as FakeElement;
    cancel.dispatchEvent(clickEvent());
    await flush();
    expect(ui.calls).toHaveLength(0);
    expect(ui.prompt().hidden).toBe(true);
    expect(ui.statusSelect().value).toBe("in_progress");
  });

  test("a board payload at the target clears Pending on the next render", async () => {
    const ui = setup(() => accepted());
    ui.controls.requestTarget({ kind: "status", status: "waiting" });
    ui.promptText().value = "CI running";
    fire(ui.prompt(), "submit");
    await flush();
    expect(ui.pendingLine().textContent).toContain("Pending: Waiting");

    // The next board load carries the card at Waiting and no pending record.
    setPendingBoardChanges([]);
    const next = setup(() => accepted(), { status: "waiting" });
    expect(next.pendingLine().hidden).toBe(true);
    expect(next.statusSelect().value).toBe("waiting");
    expect(next.statusSelect().disabled).toBe(false);
    expect(next.calls).toHaveLength(0);
  });

  test("changing the status field to Canceled prompts for a reason, then sends", async () => {
    const ui = setup(() => accepted({ targetStatus: "canceled", note: null, reason: "Dropped" }));
    ui.statusSelect().value = "canceled";
    fire(ui.statusSelect(), "change");
    expect(ui.prompt().hidden).toBe(false);
    expect(ui.promptLabel().textContent).toContain("Cancel reason");
    expect(ui.calls).toHaveLength(0);

    ui.promptText().value = "No longer needed";
    fire(ui.prompt(), "submit");
    await flush();
    expect(ui.calls).toHaveLength(1);
    expect(ui.calls[0]?.body).toEqual({
      expectedVersion: 3,
      status: "canceled",
      reason: "No longer needed",
    });
    expect(ui.pendingLine().textContent).toContain("Pending: Canceled");
  });

  test("reassign sends the bot target with no prompt", async () => {
    const ui = setup(() => accepted({ targetStatus: null, targetBot: "nova", note: null }));
    ui.ownerSelect().value = "nova";
    fire(ui.ownerSelect(), "change");
    await flush();
    expect(ui.prompt().hidden).toBe(true);
    expect(ui.calls).toHaveLength(1);
    expect(ui.calls[0]?.body).toEqual({ expectedVersion: 3, bot: "nova" });
    expect(ui.pendingLine().textContent).toContain("Pending: owner nova");
    // The owner field stays on the server owner until a load shows the move:
    // a fresh render from the same subject value reads atlas again.
    const again = setup(() => accepted());
    expect(again.ownerSelect().value).toBe("atlas");
  });

  test("while pending, a second change sends no second request", async () => {
    const ui = setup(() => accepted());
    ui.controls.requestTarget({ kind: "status", status: "waiting" });
    ui.promptText().value = "CI running";
    fire(ui.prompt(), "submit");
    await flush();
    expect(ui.calls).toHaveLength(1);

    expect(ui.controls.requestTarget({ kind: "status", status: "done" })).toBe(false);
    ui.statusSelect().value = "done";
    fire(ui.statusSelect(), "change");
    await flush();
    expect(ui.calls).toHaveLength(1);
    expect(ui.feedback().textContent).toContain("already has a change waiting");
  });

  test("a pending record from the payload renders without sending anything", async () => {
    setPendingBoardChanges([pending({ targetStatus: "done", note: null })]);
    const ui = setup(() => accepted());
    expect(ui.pendingLine().hidden).toBe(false);
    expect(ui.pendingLine().textContent).toContain("Pending: Done");
    expect(ui.statusSelect().disabled).toBe(true);
    expect(ui.controls.requestTarget({ kind: "status", status: "planned" })).toBe(false);
    await flush();
    expect(ui.calls).toHaveLength(0);
  });

  test("a saved-but-not-woken pending record says the bot was not woken", async () => {
    const ui = setup(() => accepted({ woken: false }));
    ui.controls.requestTarget({ kind: "status", status: "done" });
    await flush();
    expect(ui.calls).toHaveLength(1);
    expect(ui.pendingLine().textContent).toContain("Pending: Waiting");
    expect(ui.pendingLine().textContent).toContain("Change saved. The owning bot was not woken.");
  });

  test("a version conflict renders the current status and owner on the control", async () => {
    const ui = setup(() => ({
      status: 409,
      body: {
        ok: false,
        error: "That card changed since you saw it. Refresh the board and try again.",
        code: "version_conflict",
        currentVersion: 7,
        currentStatus: "planned",
        currentOwner: "nova",
      },
    }));
    ui.statusSelect().value = "done";
    fire(ui.statusSelect(), "change");
    await flush();
    expect(ui.calls).toHaveLength(1);
    expect(ui.feedback().hidden).toBe(false);
    expect(ui.feedback().textContent).toContain("Current now: Planned, owner nova.");
    // The fields reset to the current state the reply named.
    expect(ui.statusSelect().value).toBe("planned");
    expect(ui.ownerSelect().value).toBe("nova");
    expect(ui.pendingLine().hidden).toBe(true);
  });

  test("a pending conflict names the pending target in the way", async () => {
    const ui = setup(() => ({
      status: 409,
      body: {
        ok: false,
        error: "That card already has a change waiting. Wait for it to land or expire.",
        code: "pending_conflict",
        pending: pending(),
        currentVersion: 3,
        currentStatus: "in_progress",
        currentOwner: "atlas",
      },
    }));
    ui.statusSelect().value = "done";
    fire(ui.statusSelect(), "change");
    await flush();
    expect(ui.feedback().textContent).toContain("Pending: Waiting");
    expect(ui.pendingLine().hidden).toBe(false);
  });

  test("an unreadable version sends nothing and shows the unknown-version line", async () => {
    const ui = setup(() => accepted(), { version: null });
    ui.statusSelect().value = "done";
    fire(ui.statusSelect(), "change");
    await flush();
    expect(ui.versionReads()).toBe(1);
    expect(ui.calls).toHaveLength(0);
    expect(ui.feedback().textContent).toContain("Could not read the card version.");
    expect(ui.statusSelect().value).toBe("in_progress");
  });

  test("fields and prompt render for a phone sheet, with the stacking rules in the stylesheet", () => {
    const ui = setup(() => accepted());
    // Both fields and the prompt exist in the rendered structure a phone sheet
    // shows; the CSS below is what stacks them inside 390px.
    expect(ui.statusSelect()).not.toBeNull();
    expect(ui.ownerSelect()).not.toBeNull();
    ui.controls.requestTarget({ kind: "status", status: "canceled" });
    expect(ui.prompt().hidden).toBe(false);
    expect(ui.promptText()).not.toBeNull();

    const css = readFileSync(join(import.meta.dir, "..", "src", "client", "styles.css"), "utf8");
    const phoneBlock = css.slice(css.lastIndexOf("@media (max-width: 760px)"));
    expect(phoneBlock).toContain(".board-change-field");
    expect(phoneBlock).toContain("flex: 1 1 100%");
    expect(phoneBlock).toContain(".board-change-prompt-text");
    expect(css).toContain(".board-change-controls");
  });
});
