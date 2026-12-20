import { afterEach, describe, expect, test } from "bun:test";
import { type BotWorkRow, findOrphanWorkers, type OrphanReport } from "../src/board";
import { initDecisions } from "../src/client/decisions";
import { initOrphans } from "../src/client/orphans";
import type { BoardViewSnapshot } from "../src/decisions";
import { clickEvent, FakeDocument, type FakeElement, findByClass } from "./fake-dom";

const NOW = Date.now();

const globals = globalThis as Record<string, unknown>;
const saved = { document: globals.document, window: globals.window, CSS: globals.CSS };

afterEach(() => {
  globals.document = saved.document;
  globals.window = saved.window;
  globals.CSS = saved.CSS;
});

interface World {
  doc: FakeDocument;
  openButton: FakeElement;
  count: FakeElement;
  view: FakeElement;
  list: FakeElement;
  close: FakeElement;
  board: FakeElement;
  detail: FakeElement;
  searchPanel: FakeElement;
  scrollTo: [number, number][];
}

function makeWorld(missing = false): World {
  const doc = new FakeDocument();
  const mk = (id: string, tag = "div") => {
    // The missing world never registers the orphans ids, so lookups miss.
    const node =
      missing && id.startsWith("orphans-")
        ? doc.createElement(tag)
        : doc.register(id, doc.createElement(tag));
    doc.body.append(node);
    return node;
  };
  const openButton = mk("orphans-open", "button");
  const count = mk("orphans-count", "span");
  const view = mk("orphans-view", "section");
  view.hidden = true;
  const list = mk("orphans-list");
  view.append(list);
  const close = mk("orphans-close", "button");
  const detail = mk("detail");
  const searchPanel = mk("search-panel");
  searchPanel.hidden = true;
  const board = doc.createElement("main");
  doc.body.append(board);
  const scrollTo: [number, number][] = [];
  globals.document = doc;
  globals.window = {
    scrollY: 0,
    scrollTo: (x: number, y: number) => scrollTo.push([x, y]),
    scrollBy: () => {},
    getSelection: () => ({ toString: () => "" }),
  };
  globals.CSS = { escape: (s: string) => s };
  return { doc, openButton, count, view, list, close, board, detail, searchPanel, scrollTo };
}

interface Harness {
  world: World;
  disabledCalls: boolean[];
  applied: BoardViewSnapshot[];
  captures: number;
  setReport: (report: OrphanReport | undefined) => void;
  view: ReturnType<typeof initOrphans>;
}

function makeHarness(missing = false): Harness {
  const world = makeWorld(missing);
  let report: OrphanReport | undefined;
  const disabledCalls: boolean[] = [];
  const applied: BoardViewSnapshot[] = [];
  let captures = 0;
  const view = initOrphans({
    getReport: () => report,
    boardEl: world.board as unknown as HTMLElement,
    captureState: () => {
      captures += 1;
      return {
        bots: ["atlas"],
        columnSettings: { order: [], hidden: [], hiddenBots: [] },
        boardScrollLeft: 120,
        boardScrollTop: 64,
        windowScrollY: 480,
        focusedCardId: null,
      };
    },
    applyState: (state) => applied.push(state),
    setControlsDisabled: (disabled) => disabledCalls.push(disabled),
    closeOtherViews: () => {
      world.searchPanel.hidden = true;
    },
  });
  return {
    world,
    disabledCalls,
    applied,
    get captures() {
      return captures;
    },
    setReport: (next) => {
      report = next;
    },
    view,
  };
}

const workRow = (over: Partial<BotWorkRow> = {}): BotWorkRow => ({
  dispatchId: "ctx_row",
  state: "working",
  agent: "opencode",
  title: "Do the thing",
  startedAt: NOW - 25 * 60_000,
  pr: null,
  workspace: "ws-a",
  source: "Home",
  server: null,
  retryOf: null,
  followUpOf: null,
  ...over,
});

const LINKED = new Set(["ctx_orig", "ctx_latest"]);

function orphanReport(): OrphanReport {
  return findOrphanWorkers(LINKED, [
    {
      bot: "atlas",
      rows: [
        workRow({ dispatchId: "ctx_orig", title: "Matched by original ref" }),
        workRow({ dispatchId: "ctx_latest", title: "Matched by latest id" }),
        workRow({
          dispatchId: "ctx_orphan",
          title: "No card work",
          agent: "opencode",
          state: "working",
          workspace: "very-long-workspace-name-for-the-board",
          source: "Home",
          server: "srv-1",
          pr: { number: 9, url: "https://example.test/pr/9" },
        }),
        workRow({ dispatchId: "ctx_orphan", title: "No card work" }),
        workRow({ dispatchId: "ctx_finished", title: "Finished hidden work", state: "completed" }),
      ],
    },
  ]);
}

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

describe("workers without a card view", () => {
  test("complete coverage lists only the active unmatched worker, once, with source and workspace", () => {
    const h = makeHarness();
    const report = orphanReport();
    expect(report.complete).toBe(true);
    expect(report.total).toBe(1);
    h.setReport(report);
    h.view.update();
    expect(h.world.count.textContent).toBe("1");
    expect(h.world.openButton.getAttribute("aria-label")).toBe("Workers without a card, 1");
    expect(h.world.openButton.classList.contains("has-orphans")).toBe(true);

    h.world.openButton.dispatchEvent(clickEvent());
    expect(h.world.view.hidden).toBe(false);
    expect(h.world.board.hidden).toBe(true);
    const text = h.world.list.textContent;
    expect(occurrences(text, "No card work")).toBe(1);
    expect(text).toContain("atlas");
    expect(text).toContain("opencode");
    expect(text).toContain("working");
    expect(text).toContain("Started");
    expect(text).toContain("25m ago");
    expect(text).toContain("Source: Home");
    expect(text).toContain("Workspace: very-long-workspace-name-for-the-board");
    expect(text).toContain("Server: srv-1");
    expect(text).toContain("PR #9");
    expect(text).not.toContain("Matched by original ref");
    expect(text).not.toContain("Matched by latest id");
    expect(text).not.toContain("Finished hidden work");
    expect(text).not.toContain("did not finish");
    expect(text).not.toContain("No running workers without a card");
    // Read-only: no buttons in the list, and the pull request stays a plain link.
    expect(h.world.list.querySelectorAll("button")).toHaveLength(0);
    const link = findByClass(h.world.list, "orphan-pr");
    expect(link?.tagName).toBe("A");
    expect((link as unknown as { href?: string }).href).toBe("https://example.test/pr/9");
    // Clicking a row changes nothing: no card is invented, nothing is applied.
    const row = findByClass(h.world.list, "orphan-row");
    row?.dispatchEvent(clickEvent());
    expect(h.world.view.hidden).toBe(false);
    expect(h.applied).toHaveLength(0);
  });

  test("incomplete coverage shows the banner and found orphans, never an all-clear or a total", () => {
    const h = makeHarness();
    const report = findOrphanWorkers(
      LINKED,
      [{ bot: "atlas", rows: [workRow({ dispatchId: "ctx_orphan", title: "No card work" })] }],
      ["nova"],
    );
    expect(report.complete).toBe(false);
    expect("total" in report).toBe(false);
    h.setReport(report);
    h.view.update();
    // The visible badge carries the partial ellipsis, never a bare total look.
    expect(h.world.count.textContent).toBe("1…");
    expect(h.world.openButton.getAttribute("aria-label")).toContain("found so far");
    expect(h.world.openButton.getAttribute("aria-label")).toContain("did not finish");

    h.world.openButton.dispatchEvent(clickEvent());
    const viewText = `${h.world.view.textContent} ${h.world.openButton.textContent}`;
    expect(viewText).toContain("did not finish for nova");
    expect(viewText).toContain("No card work");
    expect(viewText).not.toContain("No running workers without a card");
    expect(viewText.toLowerCase()).not.toContain("total");
    expect(h.world.openButton.getAttribute("aria-label")?.toLowerCase()).not.toContain("total");

    // The next refresh completes coverage: banner lifts, list stays.
    h.setReport(
      findOrphanWorkers(LINKED, [
        { bot: "atlas", rows: [workRow({ dispatchId: "ctx_orphan", title: "No card work" })] },
        { bot: "nova", rows: [] },
      ]),
    );
    h.view.update();
    // Complete coverage drops the partial marker: the badge is the bare total.
    expect(h.world.count.textContent).toBe("1");
    const completed = h.world.list.textContent;
    expect(completed).not.toContain("did not finish");
    expect(completed).toContain("No card work");
  });

  test("a retained report shows its checked time, and pending says a newer check is running", () => {
    const h = makeHarness();
    const base = findOrphanWorkers(LINKED, [
      { bot: "atlas", rows: [workRow({ dispatchId: "ctx_orphan", title: "No card work" })] },
    ]);
    h.setReport({ ...base, comparedAt: NOW - 120_000, pending: true });
    h.view.update();
    h.world.openButton.dispatchEvent(clickEvent());
    const checked = findByClass(h.world.list, "orphans-checked");
    expect(checked?.textContent).toContain("Checked");
    expect(checked?.textContent).toContain("Checking again for newer results.");
    // A fresh complete report replaces the pending notice cleanly.
    h.setReport({ ...base, comparedAt: NOW, pending: false });
    h.view.update();
    const fresh = findByClass(h.world.list, "orphans-checked");
    expect(fresh?.textContent).toContain("Checked");
    expect(fresh?.textContent).not.toContain("Checking again");
  });

  test("incomplete coverage with nothing found still never reads as an all-clear", () => {
    const h = makeHarness();
    h.setReport(findOrphanWorkers(LINKED, [], ["nova"]));
    h.view.update();
    expect(h.world.count.textContent).toBe("…");
    expect(h.world.openButton.getAttribute("aria-label")).toContain("none found so far");
    h.world.openButton.dispatchEvent(clickEvent());
    const text = h.world.list.textContent;
    expect(text).toContain("did not finish for nova");
    expect(text).toContain("found so far");
    expect(text).not.toContain("No running workers without a card");
    expect(text.toLowerCase()).not.toContain("total");
  });

  test("an empty successful read is the all-clear, and only then", () => {
    const h = makeHarness();
    h.setReport(findOrphanWorkers(LINKED, [{ bot: "nova", rows: [] }]));
    h.view.update();
    expect(h.world.count.textContent).toBe("0");
    expect(h.world.openButton.getAttribute("aria-label")).toBe("Workers without a card, none");
    h.world.openButton.dispatchEvent(clickEvent());
    const text = h.world.list.textContent;
    expect(text).toContain("No running workers without a card.");
    expect(text).not.toContain("Checking for running workers");
    expect(text).not.toContain("did not finish");
  });

  test("no report yet reads as checking on the button and in the view, never as zero", () => {
    const h = makeHarness();
    h.setReport(undefined);
    h.view.update();
    expect(h.world.count.textContent).toBe("…");
    expect(h.world.openButton.getAttribute("aria-label")).toContain("checking; not yet known");
    expect(h.world.openButton.classList.contains("has-orphans")).toBe(false);
    h.world.openButton.dispatchEvent(clickEvent());
    const checking = h.world.list.textContent;
    expect(checking).toContain("Checking for running workers without a card");
    expect(checking).not.toContain("No running workers without a card");

    // When the comparison lands, the next update paints the real result. The
    // checking state above is the only paint before it: no zero in between.
    h.setReport(findOrphanWorkers(LINKED, [{ bot: "nova", rows: [] }]));
    h.view.update();
    expect(h.world.list.textContent).toContain("No running workers without a card.");
    expect(h.world.list.textContent).not.toContain("Checking for running workers");
  });

  test("open and close restore the board through the shared snapshot", () => {
    const h = makeHarness();
    h.setReport(orphanReport());
    h.view.update();
    h.world.openButton.dispatchEvent(clickEvent());
    h.world.openButton.dispatchEvent(clickEvent());
    expect(h.captures).toBe(1);
    expect(h.disabledCalls).toEqual([true]);
    expect(h.world.scrollTo).toContainEqual([0, 0]);
    expect(h.world.doc.activeElement).toBe(h.world.close);

    h.world.close.dispatchEvent(clickEvent());
    expect(h.world.view.hidden).toBe(true);
    expect(h.world.board.hidden).toBe(false);
    expect(h.disabledCalls).toEqual([true, false]);
    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]?.bots).toEqual(["atlas"]);
    expect(h.applied[0]?.boardScrollLeft).toBe(120);
    expect(h.applied[0]?.windowScrollY).toBe(480);
    // No saved card focus: close lands on the header button, before applyState runs in real wiring.
    expect(h.world.doc.activeElement).toBe(h.world.openButton);

    // Escape closes too, but not while the details dialog is open.
    h.world.openButton.dispatchEvent(clickEvent());
    h.world.detail.open = true;
    h.world.doc.dispatchEvent({ type: "keydown", key: "Escape" });
    expect(h.world.view.hidden).toBe(false);
    h.world.detail.open = false;
    h.world.doc.dispatchEvent({ type: "keydown", key: "Escape" });
    expect(h.world.view.hidden).toBe(true);
    expect(h.world.board.hidden).toBe(false);
  });

  test("opening hides the search panel through closeOtherViews", () => {
    const h = makeHarness();
    h.setReport(orphanReport());
    h.world.searchPanel.hidden = false;
    h.world.openButton.dispatchEvent(clickEvent());
    expect(h.world.searchPanel.hidden).toBe(true);
  });

  test("a refresh keeps focus off the bare page when the focused row survives", () => {
    const h = makeHarness();
    h.setReport(orphanReport());
    h.view.update();
    h.world.openButton.dispatchEvent(clickEvent());
    const link = findByClass(h.world.list, "orphan-pr");
    link?.focus();
    expect(h.world.doc.activeElement).toBe(link);
    h.view.update();
    expect(h.world.doc.activeElement).not.toBe(h.world.doc.body);
    expect(h.world.doc.activeElement).not.toBeNull();
  });
});

describe("workers view beside decisions", () => {
  test("decisions and workers views close each other, and closing restores the board once per view", () => {
    const world = makeWorld();
    const mkDecisions = (id: string, tag = "div") => {
      const node = world.doc.register(id, world.doc.createElement(tag));
      world.doc.body.append(node);
      return node;
    };
    const decisionsOpen = mkDecisions("decisions-open", "button");
    mkDecisions("decisions-count", "span");
    const decisionsViewEl = mkDecisions("decisions-view", "section");
    decisionsViewEl.hidden = true;
    const decisionsList = mkDecisions("decisions-list");
    decisionsViewEl.append(decisionsList);
    const decisionsClose = mkDecisions("decisions-close", "button");

    const report: OrphanReport | undefined = orphanReport();
    const orphansApplied: BoardViewSnapshot[] = [];
    const decisionsApplied: BoardViewSnapshot[] = [];
    const disabledCalls: boolean[] = [];
    const captureState = () => ({
      bots: ["atlas"] as string[],
      columnSettings: { order: [], hidden: [], hiddenBots: [] },
      boardScrollLeft: 0,
      boardScrollTop: 0,
      windowScrollY: 0,
      focusedCardId: null,
    });

    let orphans: ReturnType<typeof initOrphans> | null = null;
    const decisions = initDecisions({
      getItems: () => [],
      boardEl: world.board as unknown as HTMLElement,
      openItem: () => {},
      captureState,
      applyState: (state) => decisionsApplied.push(state),
      setControlsDisabled: (disabled) => disabledCalls.push(disabled),
      onOpen: () => orphans?.close(),
    });
    orphans = initOrphans({
      getReport: () => report,
      boardEl: world.board as unknown as HTMLElement,
      captureState,
      applyState: (state) => orphansApplied.push(state),
      setControlsDisabled: (disabled) => disabledCalls.push(disabled),
      closeOtherViews: () => {
        decisions.close();
        world.searchPanel.hidden = true;
      },
    });
    orphans.update();
    decisions.update();

    // Decisions opens first.
    decisionsOpen.dispatchEvent(clickEvent());
    expect(decisionsViewEl.hidden).toBe(false);
    expect(world.view.hidden).toBe(true);
    expect(world.board.hidden).toBe(true);

    // Workers opens: decisions closes and restores, workers takes the board.
    world.searchPanel.hidden = false;
    world.openButton.dispatchEvent(clickEvent());
    expect(decisionsViewEl.hidden).toBe(true);
    expect(world.view.hidden).toBe(false);
    expect(world.board.hidden).toBe(true);
    expect(world.searchPanel.hidden).toBe(true);
    expect(decisionsApplied).toHaveLength(1);
    expect(orphansApplied).toHaveLength(0);
    expect(disabledCalls).toEqual([true, false, true]);

    // Decisions reopens: workers closes and restores, decisions takes the board.
    decisionsOpen.dispatchEvent(clickEvent());
    expect(world.view.hidden).toBe(true);
    expect(decisionsViewEl.hidden).toBe(false);
    expect(world.board.hidden).toBe(true);
    expect(orphansApplied).toHaveLength(1);
    expect(disabledCalls).toEqual([true, false, true, false, true]);

    // Closing decisions puts the board back; workers stays closed.
    decisionsClose.dispatchEvent(clickEvent());
    expect(decisionsViewEl.hidden).toBe(true);
    expect(world.view.hidden).toBe(true);
    expect(world.board.hidden).toBe(false);
    expect(decisionsApplied).toHaveLength(2);
    expect(orphansApplied).toHaveLength(1);
    expect(report.complete).toBe(true);
  });
});

describe("workers view never breaks the board", () => {
  test("missing view elements give a no-op handle instead of throwing", () => {
    const h = makeHarness(true);
    expect(h.view.isOpen()).toBe(false);
    expect(() => h.view.update()).not.toThrow();
    expect(() => h.view.close()).not.toThrow();
  });

  test("a throwing report read is caught inside update", () => {
    const world = makeWorld();
    const view = initOrphans({
      getReport: () => {
        throw new Error("report read failed");
      },
      boardEl: world.board as unknown as HTMLElement,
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
      closeOtherViews: () => {},
    });
    expect(() => view.update()).not.toThrow();
  });
});
