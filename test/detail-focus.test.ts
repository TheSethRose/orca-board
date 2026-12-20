import { afterAll, describe, expect, test } from "bun:test";
import { resolveDependencyChain } from "../src/board";
import { FakeDocument, findByClass } from "./fake-dom";

// src/client/detail.ts reads its dialog elements at import time. Give it a functional
// fake first, then drive the real openDetail load path with a delayed messages read:
// the answer field is focused with a draft, the messages land late, and both the draft
// value and focus must survive the two-column insertion.
const globals = globalThis as { document?: unknown; window?: unknown; fetch?: unknown };
const previous = {
  document: globals.document,
  window: globals.window,
  fetch: globals.fetch,
};
const doc = new FakeDocument();

const dialog = doc.register("detail", doc.createElement("ui-dialog"));
const content = doc.createElement("div");
content.setAttribute("data-slot", "dialog-content");
dialog.append(content);
const title = doc.register("detail-title", doc.createElement("div"));
const body = doc.register("detail-body", doc.createElement("div"));
const closeButton = doc.register("detail-close", doc.createElement("button"));
(dialog as unknown as { api: { open: () => void } }).api = {
  open: () => {
    dialog.open = true;
  },
};
content.append(title, body);
doc.body.append(dialog);

globals.document = doc;
globals.window = { addEventListener: () => {} };

let resolveMessages: ((value: unknown) => void) | null = null;
const itemDetail = {
  id: "itm_eng_37",
  title: "Build the report data",
  status: "needs_you",
  statusLabel: "Needs you",
  number: 37,
  owner: "Eng-Lead",
  assignee: null,
  changedAt: 1_700_000_100_000,
  doneMeans: null,
  description: null,
  dependencies: resolveDependencyChain(
    {
      id: "itm_eng_37",
      owner: "Eng-Lead",
      number: 37,
      title: "Build the report data",
      status: "needs_you",
      description: null,
    },
    [],
    1_700_000_100_000,
  ),
  questions: [
    {
      id: "e1",
      prompt: "Publish now?",
      context: null,
      options: [{ label: "Yes", detail: null, recommended: false }],
      multiple: false,
    },
  ],
  wait: null,
  workers: null,
  version: 1,
  prs: [],
  links: [],
  history: [],
};
const message = {
  id: "m1",
  from: "Chief",
  to: "Eng-Lead",
  subject: "Report data (#37)",
  body: "Eng-Lead #37 data is published.",
  at: 1_700_000_050_000,
  type: "handoff",
  itemRefs: [],
};
globals.fetch = (url: string) => {
  if (String(url).includes("/api/messages")) {
    return new Promise((resolve) => {
      resolveMessages = (value) => resolve(value);
    });
  }
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, item: itemDetail }),
  });
};

const { openDetail } = await import("../src/client/detail");

afterAll(() => {
  globals.document = previous.document;
  globals.window = previous.window;
  globals.fetch = previous.fetch;
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("late messages insertion in the open detail", () => {
  test("the answer draft value and focus survive the messages landing", async () => {
    openDetail(
      {
        id: "itm_eng_37",
        number: 37,
        title: "Build the report data",
        status: "needs_you",
        owner: "Eng-Lead",
        assignee: null,
        assigneeKind: null,
        doneMeans: null,
        description: null,
        snoozedUntil: null,
        changedAt: 1_700_000_100_000,
        createdAt: 0,
        closedAt: null,
        pr: null,
        wait: null,
        workers: null,
        questions: [
          {
            id: "e1",
            prompt: "Publish now?",
            context: null,
            options: [{ label: "Yes", detail: null, recommended: false }],
            multiple: false,
          },
        ],
      },
      "Needs you",
      undefined,
      undefined,
      [],
    );
    await flush();

    const field = findByClass(body, "answer-text");
    expect(field).not.toBeNull();
    const input = field as NonNullable<typeof field>;
    input.focus();
    input.value = "my drafted answer";
    input.setSelectionRange(3, 3);
    expect(doc.activeElement).toBe(input);
    expect(body.querySelector(".detail-messages")).toBeNull();

    // The delayed messages read lands while the field is focused mid-draft.
    resolveMessages?.({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, messages: [message], fetchedAt: 1_700_000_200_000 }),
    });
    await flush();

    expect(body.querySelector(".detail-messages")).not.toBeNull();
    expect(findByClass(body, "answer-text")).toBe(input);
    expect(input.value).toBe("my drafted answer");
    expect(doc.activeElement).toBe(input);
    expect(input.selectionStart).toBe(3);
    expect(input.selectionEnd).toBe(3);
    expect(dialog.open).toBe(true);
    expect(closeButton).toBeTruthy();
  });
});
