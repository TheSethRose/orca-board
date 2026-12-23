import { afterAll, describe, expect, test } from "bun:test";
import {
  resolveDependencyChain,
  type Status,
  summarizeWorkers,
  type WorkerSummary,
} from "../src/board";
import type { ItemDetail } from "../src/detail";
import { FakeDocument, type FakeElement, findByClass } from "./fake-dom";

// src/client/detail.ts reads its dialog elements at import time. Give it the shared
// fake first (the same shared-document pattern as detail-focus.test.ts), then drive
// the real read-only detail render with fake workers and descriptions only.
const globals = globalThis as { document?: unknown; window?: unknown; fetch?: unknown };
const previous = {
  document: globals.document,
  window: globals.window,
  fetch: globals.fetch,
};
const shared = globalThis as { __orcaDetailDoc?: FakeDocument };
if (!shared.__orcaDetailDoc) shared.__orcaDetailDoc = new FakeDocument();
const doc = shared.__orcaDetailDoc;
const fresh = doc.getElementById("detail") === null;
const dialog = fresh
  ? doc.register("detail", doc.createElement("ui-dialog"))
  : (doc.getElementById("detail") as FakeElement);
const content = fresh
  ? doc.createElement("div")
  : ((dialog.children[0] ?? doc.createElement("div")) as FakeElement);
if (fresh) content.setAttribute("data-slot", "dialog-content");
if (fresh) dialog.append(content);
const title = fresh
  ? doc.register("detail-title", doc.createElement("div"))
  : (doc.getElementById("detail-title") as FakeElement);
const body = fresh
  ? doc.register("detail-body", doc.createElement("div"))
  : (doc.getElementById("detail-body") as FakeElement);
const closeButton = fresh
  ? doc.register("detail-close", doc.createElement("button"))
  : (doc.getElementById("detail-close") as FakeElement);
if (fresh) {
  (dialog as unknown as { api: { open: () => void } }).api = {
    open: () => {
      dialog.open = true;
    },
  };
  content.append(title, body);
  doc.body.append(dialog);
}

globals.document = doc;
globals.window = { addEventListener: () => {} };

const { openDetailReadOnly } = await import("../src/client/detail");

afterAll(() => {
  globals.document = previous.document;
  globals.window = previous.window;
  globals.fetch = previous.fetch;
});

const at = 1_700_000_100_000;

function fakeWorker(rawState: string, status: Status): WorkerSummary {
  const workers = summarizeWorkers(
    [
      {
        kind: "dispatch",
        ref: "ctx_fake_worker",
        latest: "ctx_fake_worker",
        title: "Fake work",
        agent: "opencode",
        state: rawState,
        startedAt: at - 3_600_000,
        settledAt: at - 60_000,
        reason: null,
      },
    ],
    { owner: "Eng-Lead", assigneeIsSelf: false, status },
  );
  const worker = workers?.[0];
  if (!worker) throw new Error("fake worker did not summarize");
  return worker;
}

function fakeDetail(over: {
  status: Status;
  statusLabel: string;
  description?: string | null;
  workers?: WorkerSummary[] | null;
}): ItemDetail {
  const description = over.description ?? null;
  return {
    id: "itm_fake_card",
    title: "Fake card",
    status: over.status,
    statusLabel: over.statusLabel,
    number: 99,
    owner: "Eng-Lead",
    assignee: null,
    changedAt: at,
    doneMeans: null,
    description,
    dependencies: resolveDependencyChain(
      {
        id: "itm_fake_card",
        owner: "Eng-Lead",
        number: 99,
        title: "Fake card",
        status: over.status,
        description,
      },
      [],
      at,
    ),
    questions: [],
    wait: null,
    workers: over.workers ?? null,
    version: 1,
    prs: [],
    links: [],
    history: [],
  };
}

describe("plain-words Depends on line", () => {
  test("renders its text with no malformed error", () => {
    openDetailReadOnly(
      fakeDetail({
        status: "planned",
        statusLabel: "Planned",
        description: "Depends on: Seth confirming each level.",
      }),
    );
    expect(findByClass(body, "dependency-invalid")).toBeNull();
    expect(body.textContent).not.toContain("Malformed Depends on line");
    expect(body.textContent).toContain("Seth confirming each level.");
  });

  test("a broken card link still renders the malformed error", () => {
    openDetailReadOnly(
      fakeDetail({
        status: "planned",
        statusLabel: "Planned",
        description: "Depends on: [Eng-Lead #37](item:38)",
      }),
    );
    expect(findByClass(body, "dependency-invalid")).not.toBeNull();
    expect(body.textContent).toContain("Malformed Depends on line");
  });
});

describe("stopped worker", () => {
  test("on a Done card renders neutral Stopped with no ctx_ id", () => {
    openDetailReadOnly(
      fakeDetail({
        status: "done",
        statusLabel: "Done",
        workers: [fakeWorker("stopped", "done")],
      }),
    );
    const row = findByClass(body, "worker-row");
    expect(row).not.toBeNull();
    const workerRow = row as FakeElement;
    expect(workerRow.textContent).toContain("Stopped");
    expect(workerRow.textContent).not.toContain("Failed");
    expect(workerRow.textContent).not.toContain("ctx_");
    expect(workerRow.classList.contains("is-stopped")).toBe(true);
    expect(workerRow.classList.contains("is-failed")).toBe(false);
    expect(findByClass(body, "worker-failure")).toBeNull();
    expect(findByClass(body, "worker-dispatch")).toBeNull();
    expect(closeButton).toBeTruthy();
  });

  test("on an open card still warns in red", () => {
    openDetailReadOnly(
      fakeDetail({
        status: "in_progress",
        statusLabel: "In progress",
        workers: [fakeWorker("stopped", "in_progress")],
      }),
    );
    const row = findByClass(body, "worker-row");
    expect(row).not.toBeNull();
    const workerRow = row as FakeElement;
    expect(workerRow.textContent).toContain("Stopped");
    expect(workerRow.textContent).not.toContain("ctx_");
    expect(workerRow.classList.contains("is-failed")).toBe(true);
    expect(findByClass(body, "worker-failure")).not.toBeNull();
  });

  test("a real failure still renders red Failed on a Done card", () => {
    openDetailReadOnly(
      fakeDetail({
        status: "done",
        statusLabel: "Done",
        workers: [fakeWorker("failed", "done")],
      }),
    );
    const row = findByClass(body, "worker-row");
    expect(row).not.toBeNull();
    const workerRow = row as FakeElement;
    expect(workerRow.textContent).toContain("Failed");
    expect(workerRow.textContent).not.toContain("ctx_");
    expect(workerRow.classList.contains("is-failed")).toBe(true);
    expect(findByClass(body, "worker-failure")).not.toBeNull();
  });
});
