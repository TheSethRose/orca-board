import { afterEach, describe, expect, test } from "bun:test";
import type { Item, WorkerSummary } from "../src/board";
import { initStale } from "../src/client/stale";
import type { BoardViewSnapshot } from "../src/decisions";
import { parseStaleDays, STALE_DAYS_KEY } from "../src/stale";
import { FakeDocument, type FakeElement } from "./fake-dom";

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;

const worker = (overrides: Partial<WorkerSummary> = {}): WorkerSummary => ({
  dispatchId: "ctx_1",
  agent: "opencode",
  title: "Do the work",
  state: "finished",
  stateLabel: "Finished",
  note: null,
  noteAt: null,
  reportSubject: null,
  reportBody: null,
  reason: null,
  startedAt: null,
  settledAt: null,
  pr: null,
  ...overrides,
});

const item = (overrides: Partial<Item> = {}): Item => {
  const card: Item = {
    id: "itm_old",
    number: 7,
    title: "Forgotten work",
    status: "in_progress",
    owner: "atlas",
    assignee: null,
    assigneeKind: null,
    doneMeans: null,
    description: null,
    snoozedUntil: null,
    changedAt: NOW - 30 * DAY,
    createdAt: NOW - 40 * DAY,
    closedAt: null,
    pr: null,
    questions: [],
    wait: null,
    workers: null,
    ...overrides,
  };
  // Genuine activity mirrors the change time unless a test says otherwise.
  if (!("lastActivityAt" in overrides)) {
    card.lastActivityAt = card.changedAt === 0 ? null : card.changedAt;
  }
  return card;
};

const staleCard = item({ id: "itm_stale", title: "Forgotten work" });
const snoozedBackCard = item({
  id: "itm_returned",
  number: 8,
  title: "Came back from snooze and sat",
  status: "planned",
  snoozedUntil: NOW - 10 * DAY,
});
const liveWorkerCard = item({
  id: "itm_live",
  number: 9,
  title: "Live worker old card",
  workers: [worker({ state: "running", stateLabel: "Running" })],
});
const needsYouCard = item({
  id: "itm_needs",
  number: 10,
  title: "Waiting on you",
  status: "needs_you",
});
const freshCard = item({ id: "itm_fresh", number: 11, title: "Fresh work", changedAt: NOW - DAY });

interface World {
  doc: FakeDocument;
  openButton: FakeElement;
  count: FakeElement;
  view: FakeElement;
  list: FakeElement;
  close: FakeElement;
  days: FakeElement;
  detail: FakeElement;
  board: FakeElement;
}

const globals = globalThis as Record<string, unknown>;
const saved = { document: globals.document, window: globals.window };

afterEach(() => {
  globals.document = saved.document;
  globals.window = saved.window;
});

function makeWorld(): World {
  const doc = new FakeDocument();
  const openButton = doc.register("stale-open", doc.createElement("button"));
  const count = doc.register("stale-count", doc.createElement("span"));
  const view = doc.register("stale-view", doc.createElement("section"));
  view.hidden = true;
  const close = doc.register("stale-close", doc.createElement("button"));
  const days = doc.register("stale-days", doc.createElement("input"));
  const list = doc.register("stale-list", doc.createElement("div"));
  view.append(close, days, list);
  const detail = doc.register("detail", doc.createElement("div"));
  const board = doc.createElement("main");
  doc.body.append(openButton, count, view, detail, board);
  globals.document = doc;
  globals.window = {
    scrollY: 0,
    scrollTo: () => {},
    scrollBy: () => {},
    getSelection: () => ({ toString: () => "" }),
  };
  globals.CSS = { escape: (s: string) => s };
  return { doc, openButton, count, view, list, close, days, detail, board };
}

interface Harness {
  opened: Item[];
  applied: BoardViewSnapshot[];
  disabledCalls: boolean[];
  storage: Map<string, string>;
  days: () => number;
  /** Order of onOpen and capture calls, so a test can prove onOpen runs first. */
  events: string[];
  view: ReturnType<typeof initStale>;
}

function wire(world: World, items: Item[], storage: Map<string, string>): Harness {
  const harness = {
    opened: [] as Item[],
    applied: [] as BoardViewSnapshot[],
    disabledCalls: [] as boolean[],
    storage,
    days: () => parseStaleDays(storage.get(STALE_DAYS_KEY) ?? null),
    events: [] as string[],
    view: undefined as unknown as ReturnType<typeof initStale>,
  } satisfies Harness;
  const view = initStale({
    getItems: () => items,
    boardEl: world.board as unknown as HTMLElement,
    openItem: (entry) => harness.opened.push(entry),
    onOpen: () => harness.events.push("onOpen"),
    captureState: () => {
      harness.events.push("capture");
      return {
        bots: ["atlas"],
        columnSettings: { order: [], hidden: ["done"], hiddenBots: [] },
        boardScrollLeft: 12,
        boardScrollTop: 34,
        windowScrollY: 56,
        focusedCardId: null,
      };
    },
    applyState: (state) => harness.applied.push(state),
    setControlsDisabled: (disabled) => harness.disabledCalls.push(disabled),
    getDays: harness.days,
    setDays: (days) => storage.set(STALE_DAYS_KEY, String(days)),
  });
  harness.view = view;
  // The board's render calls update on every load; the harness does the same.
  view.update();
  return harness;
}

const click = (element: FakeElement) => element.dispatchEvent({ type: "click" });
const rowButtons = (world: World) => world.list.querySelectorAll(".stale-open");
const rowIds = (world: World) =>
  world.list.querySelectorAll(".stale-row").map((row) => row.dataset.id);

const allItems = () => [staleCard, snoozedBackCard, liveWorkerCard, needsYouCard, freshCard];

describe("stale view through the clicked count", () => {
  test("count and list show only the qualifying cards, with why each qualifies", () => {
    const world = makeWorld();
    const harness = wire(world, allItems(), new Map());
    expect(world.count.textContent).toBe("2");

    click(world.openButton);
    expect(world.view.hidden).toBe(false);
    expect(world.board.hidden).toBe(true);
    expect(harness.disabledCalls).toEqual([true]);
    // Most stale (snooze return 10 days ago) ... no: the 30-day card has the
    // older last movement, so it sorts first.
    expect(rowIds(world)).toEqual(["itm_stale", "itm_returned"]);
    const text = world.list.textContent;
    expect(text).toContain("Forgotten work");
    expect(text).toContain("atlas");
    expect(text).toContain("atlas #7");
    expect(text).toContain("In progress");
    expect(text).toContain("Last activity 30d ago");
    expect(text).toContain("Came back from snooze and sat");
    expect(text).toContain("Planned");
    expect(text).toContain("Snooze returned 10d ago");
    // The live-worker's old card is visibly absent, as are the others.
    expect(text).not.toContain("Live worker old card");
    expect(text).not.toContain("Waiting on you");
    expect(text).not.toContain("Fresh work");
  });

  test("opening a row and closing its details returns to the row, then closing restores the board", () => {
    const world = makeWorld();
    const harness = wire(world, allItems(), new Map());
    click(world.openButton);

    const [button] = rowButtons(world);
    if (!button) throw new Error("expected a stale row button");
    click(button);
    expect(harness.opened.map((entry) => entry.id)).toEqual(["itm_stale"]);

    // Details close: back to this row in the stale list, board still hidden.
    world.detail.dispatchEvent({ type: "openchangecomplete", detail: { value: false } });
    expect(world.view.hidden).toBe(false);
    expect(world.board.hidden).toBe(true);
    expect(world.doc.activeElement).toBe(button);

    click(world.close);
    expect(world.view.hidden).toBe(true);
    expect(world.board.hidden).toBe(false);
    expect(harness.disabledCalls).toEqual([true, false]);
    expect(harness.applied).toHaveLength(1);
    expect(harness.applied[0]?.bots).toEqual(["atlas"]);
    expect(harness.applied[0]?.columnSettings.hidden).toEqual(["done"]);
    expect(harness.applied[0]?.windowScrollY).toBe(56);
    expect(world.doc.activeElement).toBe(world.openButton);
  });

  test("changing the days in the view updates the list and persists for the next load", () => {
    const storage = new Map<string, string>();
    const world = makeWorld();
    wire(world, [snoozedBackCard], storage);
    click(world.openButton);
    expect(rowIds(world)).toEqual(["itm_returned"]);
    expect(world.days.value).toBe("7");

    // 10 days of stillness is not stale at a 14-day cut-off.
    world.days.value = "14";
    world.days.dispatchEvent({ type: "change" });
    expect(storage.get(STALE_DAYS_KEY)).toBe("14");
    expect(rowIds(world)).toEqual([]);
    expect(world.list.textContent).toContain("Nothing is stale");
    expect(world.count.textContent).toBe("0");

    // A value that is not a whole day count changes nothing and resets the box.
    world.days.value = "soon";
    world.days.dispatchEvent({ type: "change" });
    expect(storage.get(STALE_DAYS_KEY)).toBe("14");
    expect(world.days.value).toBe("14");

    // A fresh load (new document, same storage) starts from the stored setting.
    const world2 = makeWorld();
    wire(world2, [snoozedBackCard], storage);
    expect(world2.count.textContent).toBe("0");
    click(world2.openButton);
    expect(world2.days.value).toBe("14");
    expect(rowIds(world2)).toEqual([]);
  });
});

describe("stale view switched off", () => {
  test("0 days surfaces nothing in the count or the list, whatever the items say", () => {
    const world = makeWorld();
    const storage = new Map([[STALE_DAYS_KEY, "0"]]);
    wire(world, allItems(), storage);
    expect(world.count.textContent).toBe("0");

    click(world.openButton);
    expect(rowIds(world)).toEqual([]);
    expect(world.list.textContent).toContain("Stale view is off");
    expect(world.list.textContent).not.toContain("Forgotten work");

    // Turning it back on from the view brings the cards back at once.
    world.days.value = "7";
    world.days.dispatchEvent({ type: "change" });
    expect(storage.get(STALE_DAYS_KEY)).toBe("7");
    expect(rowIds(world)).toEqual(["itm_stale", "itm_returned"]);
    expect(world.count.textContent).toBe("2");
  });
});

describe("stale view creation-only rule and overlay handoff", () => {
  test("a creation-only old card shows nowhere: no count, no row", () => {
    const world = makeWorld();
    const creationOnly = item({
      id: "itm_created",
      title: "Made long ago, never touched since",
      changedAt: NOW - 30 * DAY,
      createdAt: NOW - 30 * DAY,
      lastActivityAt: null,
    });
    wire(world, [creationOnly, staleCard], new Map());
    expect(world.count.textContent).toBe("1");
    click(world.openButton);
    expect(rowIds(world)).toEqual(["itm_stale"]);
    expect(world.list.textContent).not.toContain("Made long ago");
  });

  test("onOpen runs before the board state is captured, so another view closes first", () => {
    const world = makeWorld();
    const harness = wire(world, allItems(), new Map());
    click(world.openButton);
    expect(harness.events).toEqual(["onOpen", "capture"]);
  });

  test("the close handle closes through the restore path and is a no-op when closed", () => {
    const world = makeWorld();
    const harness = wire(world, allItems(), new Map());
    harness.view.close();
    expect(harness.applied).toEqual([]);
    click(world.openButton);
    harness.view.close();
    expect(world.view.hidden).toBe(true);
    expect(world.board.hidden).toBe(false);
    expect(harness.disabledCalls).toEqual([true, false]);
    expect(harness.applied).toHaveLength(1);
    expect(harness.applied[0]?.windowScrollY).toBe(56);
  });
});

describe("stale view never breaks the board", () => {
  test("missing view elements give a no-op handle instead of throwing", () => {
    const world = makeWorld();
    world.doc.body.remove();
    // Rebuild a document with none of the stale elements registered.
    const bare = new FakeDocument();
    globals.document = bare;
    globals.window = {
      scrollY: 0,
      scrollTo: () => {},
      scrollBy: () => {},
      getSelection: () => ({ toString: () => "" }),
    };
    let update: (() => void) | undefined;
    expect(() => {
      update = initStale({
        getItems: () => [],
        boardEl: world.board as unknown as HTMLElement,
        openItem: () => {},
        captureState: () => ({
          bots: [],
          columnSettings: { order: [], hidden: [], hiddenBots: [] },
          boardScrollLeft: 0,
          boardScrollTop: 0,
          windowScrollY: 0,
          focusedCardId: null,
        }),
        applyState: () => {},
        setControlsDisabled: () => {},
        getDays: () => 7,
        setDays: () => {},
      }).update;
    }).not.toThrow();
    expect(() => update?.()).not.toThrow();
  });
});
