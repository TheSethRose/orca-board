import { afterEach, describe, expect, test } from "bun:test";
import type { Item } from "../src/board";
import { initSearch } from "../src/client/search";
import { SEARCH_EMPTY_HINT, SEARCH_INCOMPLETE_NUMBER, SEARCH_NO_MATCH } from "../src/search";
import { clickEvent, FakeDocument, type FakeElement, findByClass } from "./fake-dom";

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;

const item = (overrides: Partial<Item>): Item => ({
  id: "itm_x",
  number: 1,
  title: "A task",
  status: "in_progress",
  owner: "atlas",
  assignee: null,
  assigneeKind: null,
  doneMeans: null,
  description: null,
  snoozedUntil: null,
  changedAt: NOW - 1_000,
  createdAt: NOW - DAY,
  closedAt: null,
  workers: null,
  pr: null,
  questions: [],
  wait: null,
  ...overrides,
});

const oldDone = item({
  id: "itm_106",
  number: 106,
  title: "Migrate old analytics",
  status: "done",
  changedAt: NOW - 12 * DAY,
  closedAt: NOW - 12 * DAY,
});

const doneNoTime = item({
  id: "itm_107",
  number: 107,
  title: "Wrap up the survey",
  status: "done",
  changedAt: NOW - 12 * DAY,
  closedAt: null,
});

const canceledNoTime = item({
  id: "itm_108",
  number: 108,
  title: "Drop the old survey",
  status: "canceled",
  changedAt: NOW - 12 * DAY,
  closedAt: null,
});

const inProgress = item({
  id: "itm_109",
  number: 109,
  title: "Run the survey",
  status: "in_progress",
  changedAt: NOW - 12 * DAY,
});

interface World {
  doc: FakeDocument;
  input: FakeElement;
  panel: FakeElement;
  state: FakeElement;
  list: FakeElement;
  detail: FakeElement;
}

const globals = globalThis as Record<string, unknown>;
const savedDocument = globals.document;

afterEach(() => {
  globals.document = savedDocument;
});

function makeWorld(): World {
  const doc = new FakeDocument();
  const input = doc.register("board-search", doc.createElement("input"));
  const panel = doc.register("search-panel", doc.createElement("div"));
  panel.hidden = true;
  const state = doc.register("search-state", doc.createElement("p"));
  state.hidden = true;
  const list = doc.register("search-list", doc.createElement("div"));
  panel.append(state, list);
  const detail = doc.register("detail", doc.createElement("div"));
  doc.body.append(input, panel, detail);
  globals.document = doc;
  return { doc, input, panel, state, list, detail };
}

function type(world: World, value: string) {
  world.input.value = value;
  world.input.dispatchEvent({ type: "input" });
}

function rowButtons(world: World): FakeElement[] {
  return world.list.querySelectorAll(".search-open");
}

describe("header search panel", () => {
  test("results show title, bot, number, status, and only the evidenced close time for a finished item", () => {
    const world = makeWorld();
    const opened: Item[] = [];
    initSearch({ getItems: () => [oldDone], openItem: (i) => opened.push(i) });
    type(world, "106");
    expect(world.panel.hidden).toBe(false);
    expect(rowButtons(world)).toHaveLength(1);
    const rowText = world.list.textContent;
    expect(rowText).toContain("Migrate old analytics");
    expect(rowText).toContain("atlas");
    expect(rowText).toContain("atlas #106");
    expect(rowText).toContain("Done");
    expect(rowText).toContain("Closed 12d ago");
    expect(rowText).toContain("Last activity 12d ago");
    expect(rowText).not.toContain("Shipped to production.");
    expect(opened).toEqual([]);
  });

  test("a finished result with no evidenced close time labels its last activity time", () => {
    const world = makeWorld();
    initSearch({ getItems: () => [doneNoTime, canceledNoTime], openItem: () => {} });
    type(world, "107");
    const doneText = world.list.textContent;
    expect(doneText).toContain("Wrap up the survey");
    expect(doneText).toContain("Done");
    expect(doneText).toContain("Last activity");
    expect(doneText).not.toContain("Closed");
    type(world, "108");
    const canceledText = world.list.textContent;
    expect(canceledText).toContain("Drop the old survey");
    expect(canceledText).toContain("Canceled");
    expect(canceledText).toContain("Last activity");
    expect(canceledText).not.toContain("Closed");
  });

  test("an open result labels its activity time and shows no close wording", () => {
    const world = makeWorld();
    initSearch({ getItems: () => [inProgress], openItem: () => {} });
    type(world, "109");
    const rowText = world.list.textContent;
    expect(rowText).toContain("Run the survey");
    expect(rowText).toContain("In progress");
    expect(rowText).toContain("Last activity 12d ago");
    expect(rowText).not.toContain("Closed");
  });

  test("empty query and no-match states read plainly", () => {
    const world = makeWorld();
    initSearch({ getItems: () => [oldDone], openItem: () => {} });
    type(world, "");
    expect(world.panel.hidden).toBe(false);
    expect(world.state.textContent).toBe(SEARCH_EMPTY_HINT);
    expect(rowButtons(world)).toHaveLength(0);
    type(world, "zzz no match");
    expect(world.state.hidden).toBe(false);
    expect(world.state.textContent).toBe(SEARCH_NO_MATCH);
    expect(rowButtons(world)).toHaveLength(0);
    type(world, "#");
    expect(world.state.hidden).toBe(false);
    expect(world.state.textContent).toBe(SEARCH_INCOMPLETE_NUMBER);
    expect(rowButtons(world)).toHaveLength(0);
  });

  test("opening a result opens its details and leaves the search box and loaded items exactly as they were", () => {
    const world = makeWorld();
    const loaded = [oldDone];
    const before = JSON.stringify(loaded);
    const opened: Item[] = [];
    const view = initSearch({
      getItems: () => loaded,
      openItem: (i) => opened.push(i),
    });
    type(world, "Migrate");
    const button = rowButtons(world)[0] as FakeElement;
    button.dispatchEvent(clickEvent());
    expect(opened.map((i) => i.id)).toEqual(["itm_106"]);
    // The board's own state lives outside this module (bot filter, column
    // settings, Done clear): search holds no handle to it, and the loaded
    // items it read are byte-for-byte unchanged, query still in the box.
    expect(JSON.stringify(loaded)).toBe(before);
    expect(world.input.value).toBe("Migrate");
    expect(world.panel.hidden).toBe(false);
    view.update();
    expect(rowButtons(world)).toHaveLength(1);
    // Closing the details returns focus to the row that opened them.
    world.detail.dispatchEvent({
      type: "openchangecomplete",
      detail: { value: false },
    });
    const focused = (world.doc as unknown as { activeElement: FakeElement | null }).activeElement;
    expect(focused?.dataset.id).toBe("itm_106");
    expect(focused?.className).toContain("search-open");
  });

  test("onOpen runs once when the panel opens from closed, and the close handle closes it", () => {
    const world = makeWorld();
    let opens = 0;
    const view = initSearch({
      getItems: () => [oldDone],
      openItem: () => {},
      onOpen: () => {
        opens++;
      },
    });
    type(world, "106");
    type(world, "1066");
    expect(opens).toBe(1);
    expect(world.panel.hidden).toBe(false);
    view.close(false);
    expect(world.panel.hidden).toBe(true);
    type(world, "106");
    expect(opens).toBe(2);
    view.close(true);
    expect(world.panel.hidden).toBe(true);
    expect((world.doc as unknown as { activeElement: unknown }).activeElement).toBe(world.input);
  });

  test("opening from closed keeps focus in the search box when the peer close moves it", () => {
    const world = makeWorld();
    const view = initSearch({
      getItems: () => [oldDone],
      openItem: () => {},
      // A peer view closing through its restore path moves focus to its own
      // button, the way the stale and decisions views do in the real wiring.
      onOpen: () => world.state.focus(),
    });
    world.input.focus();
    type(world, "106");
    expect(world.panel.hidden).toBe(false);
    expect((world.doc as unknown as { activeElement: unknown }).activeElement).toBe(world.input);
    view.close(false);
    expect(world.panel.hidden).toBe(true);
  });

  test("Escape from a result row closes the panel in one press and the focus return does not reopen it", () => {
    const world = makeWorld();
    initSearch({ getItems: () => [oldDone], openItem: () => {} });
    type(world, "106");
    const button = rowButtons(world)[0] as FakeElement;
    button.focus();
    expect((world.doc as unknown as { activeElement: unknown }).activeElement).toBe(button);
    world.doc.dispatchEvent({
      type: "keydown",
      key: "Escape",
      preventDefault() {},
    });
    // The fake focus() sends no event; a browser fires focus on the box when
    // the close returns focus to it. Send that event the way the browser
    // would have during the same press: the panel must stay closed.
    world.input.dispatchEvent({ type: "focus" });
    expect(world.panel.hidden).toBe(true);
    expect((world.doc as unknown as { activeElement: unknown }).activeElement).toBe(world.input);
    // Typing again still opens the panel with the box focused.
    type(world, "106");
    expect(world.panel.hidden).toBe(false);
    expect((world.doc as unknown as { activeElement: unknown }).activeElement).toBe(world.input);
  });

  test("Escape from the box itself leaves no suppression for the next genuine focus", () => {
    const world = makeWorld();
    initSearch({ getItems: () => [oldDone], openItem: () => {} });
    type(world, "106");
    expect(world.panel.hidden).toBe(false);
    // Escape with the box already focused: no focus event fires on the
    // close return, so nothing may be left armed against the next focus.
    world.input.focus();
    world.doc.dispatchEvent({
      type: "keydown",
      key: "Escape",
      preventDefault() {},
    });
    expect(world.panel.hidden).toBe(true);
    // A later genuine focus (another element held focus in between, as a
    // peer view opening would leave it) opens the panel on that one focus.
    world.state.focus();
    world.input.focus();
    world.input.dispatchEvent({ type: "focus" });
    expect(world.panel.hidden).toBe(false);
    expect((world.doc as unknown as { activeElement: unknown }).activeElement).toBe(world.input);
    type(world, "login");
    expect(world.input.value).toBe("login");
    expect(world.panel.hidden).toBe(false);
  });

  test("Escape closes the panel and returns focus to the search box", () => {
    const world = makeWorld();
    initSearch({ getItems: () => [oldDone], openItem: () => {} });
    type(world, "106");
    expect(world.panel.hidden).toBe(false);
    world.doc.dispatchEvent({
      type: "keydown",
      key: "Escape",
      preventDefault() {},
    });
    expect(world.panel.hidden).toBe(true);
    expect((world.doc as unknown as { activeElement: unknown }).activeElement).toBe(world.input);
  });

  test("a refresh re-renders open results without losing the focused row", () => {
    const world = makeWorld();
    let loaded = [oldDone];
    const view = initSearch({ getItems: () => loaded, openItem: () => {} });
    type(world, "atlas");
    const button = rowButtons(world)[0] as FakeElement;
    button.focus();
    loaded = [
      oldDone,
      item({
        id: "itm_107",
        number: 107,
        title: "Atlas follow-up",
        status: "canceled",
        changedAt: NOW - DAY,
        closedAt: NOW - DAY,
      }),
    ];
    view.update();
    expect(rowButtons(world)).toHaveLength(2);
    const focused = (world.doc as unknown as { activeElement: FakeElement | null }).activeElement;
    expect(focused?.dataset.id).toBe("itm_106");
    expect(findByClass(world.list, "search-closed")?.textContent).toBe("Closed 1d ago");
  });

  test("a press inside the open details leaves the panel open, and closing details returns focus to the row", () => {
    const world = makeWorld();
    const opened: Item[] = [];
    initSearch({ getItems: () => [oldDone], openItem: (i) => opened.push(i) });
    type(world, "106");
    expect(world.panel.hidden).toBe(false);
    const button = rowButtons(world)[0] as FakeElement;
    button.dispatchEvent(clickEvent());
    expect(opened.map((i) => i.id)).toEqual(["itm_106"]);
    // Simulate the details dialog now being open, with a press landing inside it.
    (world.detail as FakeElement & { open: boolean }).open = true;
    const insideDetail = world.doc.createElement("p") as FakeElement;
    world.detail.append(insideDetail);
    world.doc.dispatchEvent({ type: "pointerdown", target: insideDetail });
    expect(world.panel.hidden).toBe(false);
    world.detail.dispatchEvent({
      type: "openchangecomplete",
      detail: { value: true },
    });
    world.doc.dispatchEvent({ type: "pointerdown", target: insideDetail });
    expect(world.panel.hidden).toBe(false);
    (world.detail as FakeElement & { open: boolean }).open = false;
    world.detail.dispatchEvent({
      type: "openchangecomplete",
      detail: { value: false },
    });
    const focused = (world.doc as unknown as { activeElement: FakeElement | null }).activeElement;
    expect(focused?.dataset.id).toBe("itm_106");
    expect(world.panel.hidden).toBe(false);
    expect(world.input.value).toBe("106");
  });

  test("missing search elements give a no-op handle instead of throwing", () => {
    const doc = new FakeDocument();
    globals.document = doc;
    let view: ReturnType<typeof initSearch> | undefined;
    expect(() => {
      view = initSearch({ getItems: () => [], openItem: () => {} });
    }).not.toThrow();
    expect(() => view?.update()).not.toThrow();
  });
});
