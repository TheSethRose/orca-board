import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBoard,
  chainOpenTarget,
  type Item,
  normalizeItem,
  parseDependsOn,
  parseDependsOnLine,
  rankPrefix,
  resolveDependencies,
  resolveDependencyChain,
} from "../src/board";
import { parseItemDetail, withDependencyChain } from "../src/detail";

const DAY = 86_400_000;
const now = 100 * DAY;
const HOUR = 3_600_000;

const dependsOn = (...refs: string[]) =>
  `Depends on: ${refs.map((ref) => `[${ref}](item:${ref.split("#")[1]})`).join(", ")}`;

const item = (over: Partial<Item>): Item => ({
  id: "itm",
  number: null,
  title: "Write release notes",
  status: "planned",
  owner: "Eng-Lead",
  assignee: null,
  doneMeans: null,
  changedAt: now - HOUR,
  closedAt: null,
  pr: null,
  questions: [],
  workers: null,
  ...over,
  description: over.description ?? null,
  snoozedUntil: over.snoozedUntil ?? null,
  wait: over.wait ?? null,
  assigneeKind: over.assigneeKind ?? null,
  createdAt: over.createdAt ?? 0,
});

const plannedIds = (items: Item[], options: Parameters<typeof buildBoard>[1] = { now }) =>
  buildBoard(items, options)
    .columns.find((column) => column.key === "planned")
    ?.items.map((entry) => entry.id);

describe("parseDependsOn", () => {
  test("reads the exact Depends on line and ignores other lines", () => {
    const description = [
      "Some work.",
      "Depends on: [Eng-Lead #37](item:37), [Eng-Lead #38](item:38)",
      "See Eng-Lead #99 later.",
    ].join("\n");
    expect(parseDependsOn(description)).toEqual([
      { owner: "Eng-Lead", number: 37, label: "Eng-Lead #37" },
      { owner: "Eng-Lead", number: 38, label: "Eng-Lead #38" },
    ]);
  });

  test("reads nothing with no Depends on line", () => {
    expect(parseDependsOn(null)).toEqual([]);
    expect(parseDependsOn("Ready to go.")).toEqual([]);
    expect(parseDependsOn("We discussed Depends on: [Eng-Lead #37](item:37) yesterday.")).toEqual(
      [],
    );
  });

  test("drops repeated references on the line", () => {
    expect(parseDependsOn(dependsOn("Eng-Lead #37", "Eng-Lead #37"))).toEqual([
      { owner: "Eng-Lead", number: 37, label: "Eng-Lead #37" },
    ]);
  });
});

describe("list data", () => {
  test("normalizeItem carries description and snoozedUntil from the list reply", () => {
    const parsed = normalizeItem({
      uid: "itm_eng_38",
      number: 38,
      owner: { name: "Eng-Lead" },
      title: "2. Publish the report page",
      status: "planned",
      description: dependsOn("Eng-Lead #37"),
      snoozedUntil: now + HOUR,
    });
    expect(parsed?.description).toBe(dependsOn("Eng-Lead #37"));
    expect(parsed?.snoozedUntil).toBe(now + HOUR);
    expect(
      normalizeItem({ uid: "itm_x", number: 1, owner: { name: "atlas" }, status: "planned" }),
    ).toMatchObject({ description: null, snoozedUntil: null });
  });

  test("reads the rank prefix from a title", () => {
    expect(rankPrefix("7. Do the thing")).toBe(7);
    expect(rankPrefix("12) Do the thing")).toBe(12);
    expect(rankPrefix("Do the thing")).toBeNull();
  });
});

describe("dependency resolution", () => {
  test("no Depends on line means ready next", () => {
    const card = item({ id: "card", number: 40, title: "4. Announce" });
    const state = resolveDependencies([card], now).get("card");
    expect(state?.prerequisites).toEqual([]);
    expect(state?.blockedLabel).toBeNull();
    expect(state?.readyNext).toBe(true);
  });

  test("all prerequisites Done means ready next", () => {
    const done = item({
      id: "done37",
      number: 37,
      status: "done",
      title: "1. Build",
      closedAt: now - HOUR,
    });
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #37") });
    const state = resolveDependencies([done, card], now).get("card");
    expect(state?.prerequisites[0]).toMatchObject({ satisfied: true, status: "done" });
    expect(state?.blockedLabel).toBeNull();
    expect(state?.readyNext).toBe(true);
  });

  test("one Planned blocker blocks and names that blocker", () => {
    const blocker = item({ id: "b37", number: 37, title: "1. Build" });
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #37") });
    const state = resolveDependencies([blocker, card], now).get("card");
    expect(state?.blockedLabel).toBe("Blocked by Eng-Lead #37");
    expect(state?.blockedBy?.label).toBe("Eng-Lead #37");
    expect(state?.readyNext).toBe(false);
  });

  test("the label names the earliest blocker in recommended order", () => {
    const late = item({ id: "b38", number: 38, title: "9. Late" });
    const early = item({ id: "b37", number: 37, title: "1. Early" });
    const card = item({
      id: "card",
      number: 40,
      description: dependsOn("Eng-Lead #38", "Eng-Lead #37"),
    });
    const state = resolveDependencies([late, early, card], now).get("card");
    expect(state?.blockedLabel).toBe("Blocked by Eng-Lead #37");
  });

  test("a Done prerequisite outside the bot filter still satisfies", () => {
    const done = item({
      id: "done37",
      number: 37,
      owner: "atlas",
      status: "done",
      closedAt: now - HOUR,
    });
    const card = item({
      id: "card",
      number: 38,
      owner: "Eng-Lead",
      description: dependsOn("atlas #37"),
    });
    const board = buildBoard([done, card], { now, bots: ["Eng-Lead"] });
    expect(board.columns.find((c) => c.key === "done")?.items).toEqual([]);
    expect(board.dependencies.get("card")?.readyNext).toBe(true);
    expect(plannedIds([done, card], { now, bots: ["Eng-Lead"] })).toEqual(["card"]);
  });

  test("a Done prerequisite hidden by an old close time still satisfies", () => {
    const done = item({
      id: "done37",
      number: 37,
      status: "done",
      closedAt: now - 3 * DAY,
      changedAt: now - 3 * DAY,
    });
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #37") });
    const board = buildBoard([done, card], { now });
    expect(board.columns.find((c) => c.key === "done")?.items).toEqual([]);
    expect(board.dependencies.get("card")?.readyNext).toBe(true);
  });

  test("a Done prerequisite hidden by a Done clear still satisfies", () => {
    const done = item({
      id: "done37",
      number: 37,
      status: "done",
      closedAt: now - HOUR,
      changedAt: now - HOUR,
    });
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #37") });
    const board = buildBoard([done, card], {
      now,
      doneClear: { at: now - 2 * HOUR, ids: ["done37"] },
    });
    expect(board.columns.find((c) => c.key === "done")?.items).toEqual([]);
    expect(board.dependencies.get("card")?.readyNext).toBe(true);
  });

  test("a missing prerequisite is flagged in the chain and does not satisfy", () => {
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #99") });
    const state = resolveDependencyChain(card, [card], now);
    expect(state.prerequisites[0]).toMatchObject({
      label: "Eng-Lead #99",
      itemId: null,
      status: null,
      missing: true,
      satisfied: false,
    });
    expect(state.blockedLabel).toBe("Blocked by Eng-Lead #99");
    expect(state.readyNext).toBe(false);
  });

  test("a Canceled prerequisite does not satisfy", () => {
    const canceled = item({ id: "c37", number: 37, status: "canceled", title: "1. Build" });
    const card = item({ id: "card", number: 38, description: dependsOn("Eng-Lead #37") });
    const state = resolveDependencies([canceled, card], now).get("card");
    expect(state?.prerequisites[0]).toMatchObject({
      status: "canceled",
      statusLabel: "Canceled",
      canceled: true,
      satisfied: false,
    });
    expect(state?.blockedLabel).toBe("Blocked by Eng-Lead #37");
  });

  test("a two-item loop is flagged and blocked", () => {
    const a = item({
      id: "a37",
      number: 37,
      title: "1. A",
      description: dependsOn("Eng-Lead #38"),
    });
    const b = item({
      id: "b38",
      number: 38,
      title: "2. B",
      description: dependsOn("Eng-Lead #37"),
    });
    const states = resolveDependencies([a, b], now);
    expect(states.get("a37")?.loop).toBe(true);
    expect(states.get("a37")?.readyNext).toBe(false);
    expect(states.get("a37")?.blockedLabel).toBe("Dependency loop");
    expect(states.get("b38")?.loop).toBe(true);
    expect(states.get("b38")?.readyNext).toBe(false);
  });

  test("a self-dependency is a flagged loop and blocked", () => {
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: dependsOn("Eng-Lead #38"),
    });
    const state = resolveDependencies([card], now).get("card");
    expect(state?.loop).toBe(true);
    expect(state?.readyNext).toBe(false);
    expect(state?.blockedLabel).toBe("Dependency loop");
  });

  test("a cycle whose direct prerequisite is Done still labels the loop, not the Done card", () => {
    const a = item({
      id: "a37",
      number: 37,
      title: "1. A",
      description: dependsOn("Eng-Lead #38"),
    });
    const b = item({
      id: "b38",
      number: 38,
      title: "2. B",
      status: "done",
      closedAt: now - HOUR,
      description: dependsOn("Eng-Lead #37"),
    });
    const state = resolveDependencies([a, b], now).get("a37");
    expect(state?.prerequisites[0]).toMatchObject({ label: "Eng-Lead #38", satisfied: true });
    expect(state?.loop).toBe(true);
    expect(state?.readyNext).toBe(false);
    expect(state?.blockedLabel).toBe("Dependency loop");
    expect(state?.blockedBy).toBeNull();
  });
});

describe("malformed Depends on lines", () => {
  const done37 = () =>
    item({
      id: "done37",
      number: 37,
      status: "done",
      title: "1. Build",
      closedAt: now - HOUR,
    });

  const cases: [string, string][] = [
    ["mismatched number", "Depends on: [Eng-Lead #37](item:38)"],
    ["wrong scheme", "Depends on: [Eng-Lead #37](task:37)"],
    ["malformed second link", "Depends on: [Eng-Lead #37](item:37), [Eng-Lead #38](item:38"],
    ["trailing junk", "Depends on: [Eng-Lead #37](item:37) soon"],
    ["empty list", "Depends on:"],
    ["trailing space", "Depends on: [Eng-Lead #37](item:37) "],
    ["trailing tab", "Depends on: [Eng-Lead #37](item:37)\t"],
    [
      "valid first line plus a second malformed line",
      "Depends on: [Eng-Lead #37](item:37)\nDepends on: [Eng-Lead #38](item:38",
    ],
    [
      "two identical well-formed lines",
      "Depends on: [Eng-Lead #37](item:37)\nDepends on: [Eng-Lead #37](item:37)",
    ],
  ];

  for (const [name, line] of cases) {
    test(`a ${name} is invalid, not ready, and satisfies nothing`, () => {
      const card = item({ id: "card", number: 40, description: line });
      const state = resolveDependencies([done37(), card], now).get("card");
      expect(parseDependsOnLine(line)).toEqual({
        present: true,
        invalid: true,
        refs: [],
        plainText: null,
      });
      expect(state?.invalid).toBe(true);
      expect(state?.readyNext).toBe(false);
      expect(state?.prerequisites).toEqual([]);
      expect(state?.blockedLabel).toBe("Malformed Depends on line");
    });
  }

  test("a fully valid line still resolves", () => {
    expect(parseDependsOnLine("Depends on: [Eng-Lead #37](item:37), [atlas #9](item:9)")).toEqual({
      present: true,
      invalid: false,
      refs: [
        { owner: "Eng-Lead", number: 37, label: "Eng-Lead #37" },
        { owner: "atlas", number: 9, label: "atlas #9" },
      ],
      plainText: null,
    });
  });

  test("plain words with no card link are text, not malformed", () => {
    const line = "Depends on: Seth confirming each level.";
    expect(parseDependsOnLine(line)).toEqual({
      present: true,
      invalid: false,
      refs: [],
      plainText: "Seth confirming each level.",
    });
    const card = item({ id: "card", number: 40, description: line });
    const state = resolveDependencies([done37(), card], now).get("card");
    expect(state?.invalid).toBe(false);
    expect(state?.blockedLabel).toBeNull();
    expect(state?.plainText).toBe("Seth confirming each level.");
    expect(state?.prerequisites).toEqual([]);
  });
});

describe("Planned ordering", () => {
  test("Ready-next cards come first in recommended order, then blocked cards", () => {
    const readyLate = item({ id: "ready5", number: 50, title: "5. Ready late" });
    const readyEarly = item({ id: "ready3", number: 30, title: "3. Ready early" });
    const readyTie = item({ id: "ready3b", number: 31, title: "3. Ready early too" });
    const blocker = item({ id: "blocker", number: 37, title: "8. Blocker" });
    const blocked = item({
      id: "blocked1",
      number: 10,
      title: "1. Blocked first by rank",
      description: dependsOn("Eng-Lead #37"),
    });
    const items = [blocked, readyLate, blocker, readyTie, readyEarly];
    // Ready group by rank then number; the blocker is itself Ready next, so it sits in that
    // group by its rank. The blocked card is last despite its rank 1.
    expect(plannedIds(items)).toEqual(["ready3", "ready3b", "ready5", "blocker", "blocked1"]);
  });

  test("a snoozed ready card does not take a Ready-next slot", () => {
    const snoozed = item({
      id: "snoozed",
      number: 20,
      title: "1. Snoozed ready",
      snoozedUntil: now + HOUR,
    });
    const ready = item({ id: "ready", number: 90, title: "9. Ready" });
    const blocker = item({ id: "blocker", number: 37, title: "8. Blocker" });
    const blocked = item({
      id: "blocked",
      number: 30,
      title: "2. Blocked",
      description: dependsOn("Eng-Lead #37"),
    });
    const items = [snoozed, blocked, ready, blocker];
    const board = buildBoard(items, { now });
    expect(board.dependencies.get("snoozed")?.snoozed).toBe(true);
    expect(board.dependencies.get("snoozed")?.readyNext).toBe(false);
    // Unsnoozed Ready next first (the scramble-free blocker then the rank 9 card);
    // the snoozed card leaves the column and waits in the snoozed list.
    expect(plannedIds(items)).toEqual(["blocker", "ready", "blocked"]);
    expect(board.snoozed.map((entry) => entry.id)).toEqual(["snoozed"]);
  });

  test("other columns keep newest-first order", () => {
    const older = item({ id: "older", status: "in_progress", changedAt: now - 10 });
    const newer = item({ id: "newer", status: "in_progress", changedAt: now - 1 });
    const board = buildBoard([older, newer], { now });
    expect(board.columns.find((c) => c.key === "in_progress")?.items.map((i) => i.id)).toEqual([
      "newer",
      "older",
    ]);
  });
});

describe("promotion", () => {
  test("completing the last blocker promotes the card, and reopening blocks it again", () => {
    const blocker = (status: Item["status"]) =>
      item({
        id: "b37",
        number: 37,
        title: "8. Blocker",
        status,
        closedAt: status === "done" ? now - HOUR : null,
      });
    const card = item({
      id: "card",
      number: 38,
      title: "2. Publish",
      description: dependsOn("Eng-Lead #37"),
    });
    const ready = item({ id: "ready", number: 90, title: "9. Ready" });

    const before = buildBoard([blocker("planned"), card, ready], { now });
    expect(before.dependencies.get("card")?.blockedLabel).toBe("Blocked by Eng-Lead #37");
    expect(plannedIds([blocker("planned"), card, ready])).toEqual(["b37", "ready", "card"]);

    const after = buildBoard([blocker("done"), card, ready], { now });
    expect(after.dependencies.get("card")?.readyNext).toBe(true);
    expect(after.dependencies.get("card")?.blockedLabel).toBeNull();
    expect(plannedIds([blocker("done"), card, ready])).toEqual(["card", "ready"]);

    const reopened = buildBoard([blocker("planned"), card, ready], { now });
    expect(reopened.dependencies.get("card")?.readyNext).toBe(false);
    expect(reopened.dependencies.get("card")?.blockedLabel).toBe("Blocked by Eng-Lead #37");
    expect(plannedIds([blocker("planned"), card, ready])).toEqual(["b37", "ready", "card"]);
  });
});

describe("detail chain", () => {
  test("withDependencyChain resolves statuses and flags a loop for the detail", () => {
    const detail = parseItemDetail(
      JSON.stringify({
        ok: true,
        result: {
          item: {
            uid: "itm_eng_38",
            number: 38,
            owner: { name: "Eng-Lead" },
            title: "2. Publish the report page",
            status: "planned",
            description: dependsOn("Eng-Lead #37", "Eng-Lead #99"),
          },
          events: [],
        },
      }),
    );
    const blocker = item({ id: "b37", number: 37, title: "1. Build the report data" });
    const resolved = withDependencyChain(detail, [blocker], now);
    expect(resolved.dependencies.prerequisites).toEqual([
      expect.objectContaining({
        label: "Eng-Lead #37",
        itemId: "b37",
        title: "1. Build the report data",
        status: "planned",
        statusLabel: "Planned",
        missing: false,
      }),
      expect.objectContaining({ label: "Eng-Lead #99", missing: true, statusLabel: null }),
    ]);
    expect(resolved.dependencies.loop).toBe(false);

    const loopDetail = parseItemDetail(
      JSON.stringify({
        ok: true,
        result: {
          item: {
            uid: "itm_loop",
            number: 1,
            owner: { name: "Eng-Lead" },
            title: "1. Loop",
            status: "planned",
            description: dependsOn("Eng-Lead #1"),
          },
          events: [],
        },
      }),
    );
    expect(withDependencyChain(loopDetail, [], now).dependencies.loop).toBe(true);
  });

  test("a detail whose description dropped the line returns no chain from a stale list", () => {
    const staleListItem = item({
      id: "itm_eng_38",
      number: 38,
      title: "2. Publish the report page",
      description: dependsOn("Eng-Lead #37"),
    });
    const blocker = item({ id: "b37", number: 37, title: "1. Build the report data" });
    const state = resolveDependencyChain(
      {
        id: "itm_eng_38",
        owner: "Eng-Lead",
        number: 38,
        title: "2. Publish the report page",
        status: "planned",
        description: "The line was removed here.",
      },
      [staleListItem, blocker],
      now,
    );
    expect(state.prerequisites).toEqual([]);
    expect(state.invalid).toBe(false);
    expect(state.readyNext).toBe(true);
  });

  test("a malformed detail line flags invalid and resolves nothing", () => {
    const state = resolveDependencyChain(
      {
        id: "itm_bad",
        owner: "Eng-Lead",
        number: 40,
        title: "Bad line",
        status: "planned",
        description: "Depends on: [Eng-Lead #37](item:38)",
      },
      [item({ id: "b37", number: 37, status: "done", closedAt: now - HOUR })],
      now,
    );
    expect(state.invalid).toBe(true);
    expect(state.prerequisites).toEqual([]);
    expect(state.readyNext).toBe(false);
    expect(state.blockedLabel).toBe("Malformed Depends on line");
  });
});

describe("detail resolution against the shared list read", () => {
  test("no-deps opens read no list, chains follow the newest list snapshot, and a dropped line stays dropped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-deps-"));
    const argsFile = join(dir, "args.txt");
    const doneState = join(dir, "prereq-done.txt");
    const at = 1_700_000_000_000;
    const rawItem = (
      uid: string,
      number: number,
      title: string,
      status: string,
      description: string | null,
    ) =>
      JSON.stringify({
        uid,
        number,
        owner: { botId: "bot_eng-lead", name: "Eng-Lead" },
        title,
        status,
        description,
        doneMeans: "Done when done.",
        links: [],
        lastActivityAt: at,
        createdAt: at,
        updatedAt: at,
        closedAt: status === "done" ? at : null,
      });
    const depends37 = dependsOn("Eng-Lead #37");
    const listPlanned = rawItem("itm_eng_37", 37, "1. Build", "planned", null);
    const listDone = rawItem("itm_eng_37", 37, "1. Build", "done", null);
    const listRest = [
      rawItem("itm_eng_38", 38, "2. Publish", "planned", depends37),
      rawItem("itm_dropped", 42, "Dropped line", "planned", depends37),
      rawItem("itm_plain", 41, "Plain card", "planned", null),
    ].join(",");
    const details: Record<string, string> = {
      itm_eng_37: rawItem("itm_eng_37", 37, "1. Build", "planned", null),
      itm_eng_38: rawItem("itm_eng_38", 38, "2. Publish", "planned", depends37),
      itm_plain: rawItem("itm_plain", 41, "Plain card", "planned", "No dependencies here."),
      itm_dropped: rawItem(
        "itm_dropped",
        42,
        "Dropped line",
        "planned",
        "The line was removed here.",
      ),
    };
    const cli = join(dir, "fake-orca");
    await writeFile(argsFile, "");
    await writeFile(
      cli,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${argsFile}'`,
        'case " $* " in',
        '  *" bot item show --id itm_eng_37 "*)',
        `    printf '%s\\n' '{"ok":true,"result":{"item":${details.itm_eng_37},"events":[]}}' ;;`,
        '  *" bot item show --id itm_eng_38 "*)',
        `    printf '%s\\n' '{"ok":true,"result":{"item":${details.itm_eng_38},"events":[]}}' ;;`,
        '  *" bot item show --id itm_plain "*)',
        `    printf '%s\\n' '{"ok":true,"result":{"item":${details.itm_plain},"events":[]}}' ;;`,
        '  *" bot item show --id itm_dropped "*)',
        `    printf '%s\\n' '{"ok":true,"result":{"item":${details.itm_dropped},"events":[]}}' ;;`,
        '  *" bot item list "*)',
        `    if [ -f '${doneState}' ]; then printf '%s' '{"ok":true,"result":{"items":[${listDone},${listRest}],"nextCursor":null}}'; else printf '%s' '{"ok":true,"result":{"items":[${listPlanned},${listRest}],"nextCursor":null}}'; fi ;;`,
        '  *" bot list "*)',
        `    printf '%s\\n' '{"ok":true,"result":{"bots":[{"name":"Eng-Lead"}]}}' ;;`,
        "esac",
        "",
      ].join("\n"),
    );
    await chmod(cli, 0o755);

    const port = 46_000 + Math.floor(Math.random() * 1_000);
    const base = `http://127.0.0.1:${port}`;
    const server = Bun.spawn(["bun", "src/server.ts"], {
      env: {
        ...process.env,
        PORT: String(port),
        ORCA_BOARD_FIXTURE: "",
        ORCA_BOARD_CACHE_MS: "500",
        ORCA_CLI: cli,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const calls = async () =>
      (await readFile(argsFile, "utf8")).split("\n").filter((line) => line.trim() !== "");
    const listReads = async () => (await calls()).filter((line) => /\blist\b/.test(line)).length;
    try {
      const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
      let out = "";
      while (!out.includes("orca-board on")) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`server exited: ${out}`);
        out += new TextDecoder().decode(value);
      }
      reader.releaseLock();

      // Cold cache: a detail with no Depends on line performs zero list reads.
      const plain = await (await fetch(`${base}/api/items/itm_plain`)).json();
      expect(plain.ok).toBe(true);
      expect(plain.item.dependencies.prerequisites).toEqual([]);
      expect(await listReads()).toBe(0);

      // Board snapshot one shows the prerequisite Planned; the chain agrees.
      const list1 = await (await fetch(`${base}/api/items`)).json();
      expect(list1.items.find((i: { id: string }) => i.id === "itm_eng_37").status).toBe("planned");
      const detail1 = await (await fetch(`${base}/api/items/itm_eng_38`)).json();
      expect(detail1.item.dependencies.prerequisites[0]).toMatchObject({
        label: "Eng-Lead #37",
        status: "planned",
        satisfied: false,
      });

      // After the board read refreshes past the cache window, a detail opened
      // afterwards shows the new Done status from that same snapshot.
      await writeFile(doneState, "done");
      await Bun.sleep(600);
      const list2 = await (await fetch(`${base}/api/items`)).json();
      expect(list2.items.find((i: { id: string }) => i.id === "itm_eng_37").status).toBe("done");
      const detail2 = await (await fetch(`${base}/api/items/itm_eng_38`)).json();
      expect(detail2.item.dependencies.prerequisites[0]).toMatchObject({
        label: "Eng-Lead #37",
        status: "done",
        satisfied: true,
      });

      // The detail description dropped its line, so no chain is revived from the
      // list snapshot, which still carries the old line for that item.
      const dropped = await (await fetch(`${base}/api/items/itm_dropped`)).json();
      expect(dropped.item.dependencies.prerequisites).toEqual([]);
      expect(dropped.item.dependencies.invalid).toBe(false);
    } finally {
      server.kill();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("fixture detail alignment", () => {
  test("cold fixture detail for a no-deps item starts zero list reads, then aligns from the cached snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-board-count-"));
    const listPath = join(dir, "items.json");
    const counterLog = join(dir, "reads.txt");
    const preloadPath = join(dir, "counter-preload.mjs");
    await writeFile(listPath, await Bun.file("fixtures/items.json").text());
    await writeFile(
      join(dir, "item-detail.json"),
      await Bun.file("fixtures/item-detail.json").text(),
    );
    await writeFile(counterLog, "");
    // Test-only instrumentation: runs in the spawned server and counts every read
    // of the list fixture file, which is how a list load starts in fixture mode.
    await writeFile(
      preloadPath,
      [
        'import { appendFileSync } from "node:fs";',
        'const target = process.env.LIST_COUNTER_TARGET || "";',
        "const orig = Bun.file.bind(Bun);",
        "Bun.file = (path, opts) => {",
        "  if (String(path) === target) {",
        '    try { appendFileSync(process.env.LIST_COUNTER_LOG, "read\\n"); } catch {}',
        "  }",
        "  return orig(path, opts);",
        "};",
        "",
      ].join("\n"),
    );

    const port = 47_000 + Math.floor(Math.random() * 1_000);
    const base = `http://127.0.0.1:${port}`;
    const server = Bun.spawn(["bun", "--preload", preloadPath, "src/server.ts"], {
      env: {
        ...process.env,
        PORT: String(port),
        ORCA_BOARD_FIXTURE: listPath,
        ORCA_CLI: "/nonexistent/orca",
        LIST_COUNTER_TARGET: listPath,
        LIST_COUNTER_LOG: counterLog,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const readCount = async () =>
      (await readFile(counterLog, "utf8")).split("\n").filter(Boolean).length;
    try {
      const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
      let out = "";
      while (!out.includes("orca-board on")) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`server exited: ${out}`);
        out += new TextDecoder().decode(value);
      }
      reader.releaseLock();

      // Cold cache (no board load yet): the no-deps detail serves as-is, its raw
      // fixture time is untouched, and the list fixture is never opened.
      const cold = await (await fetch(`${base}/api/items/itm_102`)).json();
      expect(cold.ok).toBe(true);
      expect(cold.item.id).toBe("itm_102");
      expect(cold.item.changedAt).toBe(1_799_999_000_000);
      expect(cold.item.dependencies.prerequisites).toEqual([]);
      await Bun.sleep(200);
      expect(await readCount()).toBe(0);

      // A board load starts exactly one list read and fills the snapshot.
      const list = await (await fetch(`${base}/api/items`)).json();
      expect(list.ok).toBe(true);
      expect(await readCount()).toBe(1);

      // Alignment then comes from that cached snapshot: the detail time matches
      // the card time from the board load, with no new list read started.
      const card = list.items.find((i: { id: string }) => i.id === "itm_101");
      const aligned = await (await fetch(`${base}/api/items/itm_101`)).json();
      expect(aligned.ok).toBe(true);
      expect(aligned.item.changedAt).toBe(card.changedAt);
      expect(await readCount()).toBe(1);
    } finally {
      server.kill();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("chainOpenTarget", () => {
  test("returns the loaded card when the client list has the prerequisite", () => {
    const loaded = item({ id: "b37", number: 37, title: "1. Build" });
    const prerequisite = {
      owner: "Eng-Lead",
      number: 37,
      label: "Eng-Lead #37",
      itemId: "b37",
      title: "1. Build",
      status: "planned" as const,
      statusLabel: "Planned",
      satisfied: false,
      missing: false,
      canceled: false,
    };
    expect(chainOpenTarget([loaded], prerequisite)).toBe(loaded);
  });

  test("builds an openable stub by item id when the client list lacks the prerequisite", () => {
    const prerequisite = {
      owner: "Eng-Lead",
      number: 37,
      label: "Eng-Lead #37",
      itemId: "itm_eng_37",
      title: "1. Build the report data",
      status: "done" as const,
      statusLabel: "Done",
      satisfied: true,
      missing: false,
      canceled: false,
    };
    const target = chainOpenTarget([], prerequisite);
    expect(target.id).toBe("itm_eng_37");
    expect(target.owner).toBe("Eng-Lead");
    expect(target.number).toBe(37);
    expect(target.status).toBe("done");
    expect(target.title).toBe("1. Build the report data");
  });
});
