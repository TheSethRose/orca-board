import { afterAll, describe, expect, test } from "bun:test";
import type { BotMessage, MessageCardRef } from "../src/board";
import { clickEvent, FakeDocument, type FakeElement } from "./fake-dom";

// messages-panel.ts builds rows through dom.ts, which needs a document. Give it a
// functional fake first, then drive the real click handlers it registers: badge click
// opens the panel filtered, close returns focus, header button opens it unfiltered.
const globals = globalThis as { document?: unknown };
const previousDocument = globals.document;
const doc = new FakeDocument();
globals.document = doc;

const { createMessagesPanel } = await import("../src/client/messages-panel");
type MessagesPanelDeps = Parameters<typeof createMessagesPanel>[0];

afterAll(() => {
  globals.document = previousDocument;
});

const eng37: MessageCardRef = { id: "itm_eng_37", owner: "Eng-Lead", number: 37 };
const atlas101: MessageCardRef = { id: "itm_101", owner: "atlas", number: 101 };

const botMessage = (overrides: Partial<BotMessage>): BotMessage => ({
  id: "m1",
  from: "nova",
  to: "atlas",
  subject: "",
  body: "hello",
  at: 1_700_000_000_000,
  type: "handoff",
  itemRefs: [],
  ...overrides,
});

const messages: BotMessage[] = [
  botMessage({ id: "m-eng", subject: "Report data (#37)", body: "Eng-Lead #37 is ready" }),
  botMessage({ id: "m-101", subject: "Redirect fixed", body: "atlas #101 is done" }),
  botMessage({ id: "m-other", subject: "Lunch", body: "no card here" }),
];

function setup() {
  const elements = {
    button: doc.createElement("button"),
    panel: doc.createElement("aside"),
    backdrop: doc.createElement("div"),
    close: doc.createElement("button"),
    filterBar: doc.createElement("div"),
    filterLabel: doc.createElement("span"),
    clear: doc.createElement("button"),
    state: doc.createElement("p"),
    list: doc.createElement("div"),
  };
  elements.panel.hidden = true;
  elements.backdrop.hidden = true;
  elements.filterBar.hidden = true;
  let loads = 0;
  const panel = createMessagesPanel({
    ...elements,
    getMessages: () => messages,
    getItems: () => [eng37, atlas101],
    isFailed: () => false,
    loadMessages: () => {
      loads += 1;
    },
  } as unknown as MessagesPanelDeps);
  return { panel, elements, loadCount: () => loads };
}

describe("messages panel handlers", () => {
  test("badge click filters, header button after close opens unfiltered", () => {
    const { panel, elements } = setup();
    const badge = panel.badge(eng37, 1, "Eng-Lead #37") as unknown as FakeElement;
    expect((badge as unknown as { ariaLabel: string }).ariaLabel).toBe(
      "1 message for Eng-Lead #37",
    );

    // Badge click: filtered panel opens.
    badge.dispatchEvent(clickEvent());
    expect(elements.panel.hidden).toBe(false);
    expect(elements.filterBar.hidden).toBe(false);
    expect(elements.filterLabel.textContent).toBe("Eng-Lead #37");
    expect(elements.list.children).toHaveLength(1);

    // Close button: panel hides and focus returns to the header button.
    elements.close.dispatchEvent(clickEvent());
    expect(elements.panel.hidden).toBe(true);
    expect(doc.activeElement).toBe(elements.button);

    // Header button: same chrome, but no card filter and every row back.
    elements.button.dispatchEvent(clickEvent());
    expect(elements.panel.hidden).toBe(false);
    expect(elements.filterBar.hidden).toBe(true);
    expect(elements.list.children).toHaveLength(3);

    // Badge again, then Escape closes; header reopens unfiltered again.
    badge.dispatchEvent(clickEvent());
    expect(elements.list.children).toHaveLength(1);
    doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
    expect(elements.panel.hidden).toBe(true);
    elements.button.dispatchEvent(clickEvent());
    expect(elements.filterBar.hidden).toBe(true);
    expect(elements.list.children).toHaveLength(3);
  });

  test("backdrop click closes and header button toggles shut", () => {
    const { elements } = setup();
    elements.button.dispatchEvent(clickEvent());
    expect(elements.panel.hidden).toBe(false);
    elements.backdrop.dispatchEvent(clickEvent());
    expect(elements.panel.hidden).toBe(true);
    elements.button.dispatchEvent(clickEvent());
    expect(elements.panel.hidden).toBe(false);
    elements.button.dispatchEvent(clickEvent());
    expect(elements.panel.hidden).toBe(true);
    expect(doc.activeElement).toBe(elements.button);
  });
});
