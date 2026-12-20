import { afterEach, describe, expect, test } from "bun:test";
import { initSearch } from "../src/client/search";
import { FakeDocument, type FakeElement } from "./fake-dom";

interface World {
  doc: FakeDocument;
  input: FakeElement;
  other: FakeElement;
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
  const other = doc.register("header-button", doc.createElement("button"));
  const detail = doc.register("detail", doc.createElement("div"));
  doc.body.append(input, other, detail);
  globals.document = doc;
  return { doc, input, other, detail };
}

function type(world: World, value: string) {
  world.input.value = value;
  world.input.dispatchEvent({ type: "input" });
}

function escapeKey(world: World) {
  world.doc.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
}

const activeOf = (world: World) =>
  (world.doc as unknown as { activeElement: FakeElement | null }).activeElement;

describe("header search box (in-place filter)", () => {
  test("every keystroke reports the change, with no debounce, and activation runs first", () => {
    const world = makeWorld();
    const order: string[] = [];
    const view = initSearch({
      onQueryChange: () => order.push("change:" + view.getQuery()),
      onOpen: () => order.push("open"),
    });
    world.input.focus();
    type(world, "l");
    type(world, "lo");
    type(world, "log");
    expect(order).toEqual(["open", "change:l", "open", "change:lo", "open", "change:log"]);
    expect(view.getQuery()).toBe("log");
  });

  test("opening from a peer view keeps focus and caret in the box when the peer close moves it", () => {
    const world = makeWorld();
    initSearch({
      onQueryChange: () => {},
      // A peer view closing through its restore path moves focus to its own
      // button, the way the stale and decisions views do in the real wiring.
      onOpen: () => world.other.focus(),
    });
    world.input.value = "login";
    world.input.selectionStart = 2;
    world.input.selectionEnd = 2;
    world.input.dispatchEvent({ type: "focus" });
    expect(activeOf(world)).toBe(world.input);
    expect(world.input.selectionStart).toBe(2);
    expect(world.input.selectionEnd).toBe(2);
    expect(world.input.value).toBe("login");
  });

  test("Escape in the box clears the query, re-renders, and keeps focus in the box", () => {
    const world = makeWorld();
    let changes = 0;
    const view = initSearch({ onQueryChange: () => changes++ });
    world.input.focus();
    type(world, "login");
    expect(changes).toBe(1);
    escapeKey(world);
    expect(world.input.value).toBe("");
    expect(view.getQuery()).toBe("");
    expect(changes).toBe(2);
    expect(activeOf(world)).toBe(world.input);
  });

  test("Escape with an empty box does nothing", () => {
    const world = makeWorld();
    let changes = 0;
    initSearch({ onQueryChange: () => changes++ });
    world.input.focus();
    escapeKey(world);
    expect(changes).toBe(0);
    expect(world.input.value).toBe("");
  });

  test("Escape away from the box does not clear the query", () => {
    const world = makeWorld();
    let changes = 0;
    initSearch({ onQueryChange: () => changes++ });
    type(world, "login");
    world.other.focus();
    escapeKey(world);
    expect(world.input.value).toBe("login");
    expect(changes).toBe(1);
  });

  test("Escape while the details are open belongs to the details, not the search", () => {
    const world = makeWorld();
    let changes = 0;
    initSearch({ onQueryChange: () => changes++ });
    world.input.focus();
    type(world, "login");
    world.detail.dispatchEvent({ type: "openchangecomplete", detail: { value: true } });
    escapeKey(world);
    expect(world.input.value).toBe("login");
    expect(changes).toBe(1);
    world.detail.dispatchEvent({ type: "openchangecomplete", detail: { value: false } });
    escapeKey(world);
    expect(world.input.value).toBe("");
    expect(changes).toBe(2);
  });

  test("clear empties the box once, and the peer close handle keeps the query", () => {
    const world = makeWorld();
    let changes = 0;
    const view = initSearch({ onQueryChange: () => changes++ });
    type(world, "login");
    view.close();
    expect(world.input.value).toBe("login");
    expect(changes).toBe(1);
    view.clear();
    expect(world.input.value).toBe("");
    expect(changes).toBe(2);
    view.clear();
    expect(changes).toBe(2);
  });

  test("typing never loses the caret to the re-render callback", () => {
    const world = makeWorld();
    initSearch({
      onQueryChange: () => {
        // The board re-render replaces card nodes; the input is untouched by
        // it, so focus and selection asserted mid-type must still hold.
        expect(activeOf(world)).toBe(world.input);
        expect(world.input.selectionStart).toBe(5);
        expect(world.input.selectionEnd).toBe(5);
      },
    });
    world.input.focus();
    world.input.value = "login";
    world.input.selectionStart = 5;
    world.input.selectionEnd = 5;
    world.input.dispatchEvent({ type: "input" });
    expect(world.input.value).toBe("login");
    expect(activeOf(world)).toBe(world.input);
  });

  test("missing search input gives a no-op handle instead of throwing", () => {
    const doc = new FakeDocument();
    globals.document = doc;
    let view: ReturnType<typeof initSearch> | undefined;
    expect(() => {
      view = initSearch({ onQueryChange: () => {} });
    }).not.toThrow();
    expect(view?.getQuery()).toBe("");
    expect(() => {
      view?.clear();
      view?.close();
    }).not.toThrow();
  });
});
