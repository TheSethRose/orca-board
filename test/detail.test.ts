import { describe, expect, test } from "bun:test";
import fixture from "../fixtures/item-detail.json";
import { itemLabel, ParseError } from "../src/board";
import { ItemNotFoundError, isValidUid, parseItemDetail, readDetailFixture } from "../src/detail";

const stdout = (uid: keyof typeof fixture) => JSON.stringify(fixture[uid]);

describe("isValidUid", () => {
  test.each(["itm_101", "00000000-0000-4000-8000-000000000001", "A1"])("accepts %s", (uid) => {
    expect(isValidUid(uid)).toBe(true);
  });

  test.each(["", "-rf", "--json", "a b", "a/b", "../x", "a;b", "a\nb", "é", "x".repeat(65)])(
    "rejects %j",
    (uid) => {
      expect(isValidUid(uid)).toBe(false);
    },
  );
});

describe("parseItemDetail", () => {
  test("reads every field of a full item", () => {
    const item = parseItemDetail(stdout("itm_101"));
    expect(item).toMatchObject({
      id: "itm_101",
      title: "Approve the pricing page copy",
      status: "needs_you",
      statusLabel: "Needs you",
      number: 101,
      owner: "atlas",
      assignee: null,
      changedAt: 1799999760000,
      doneMeans: "**Pick one** of the two headline options.",
      description:
        "Two headline options are drafted. **Pick one** and the page ships.\n\n- Keep it under `eight` words\n- See [the draft PR](https://github.com/acme/web/pull/214)\n\n1. Choose a headline\n2. Tell atlas your pick",
      prs: [
        {
          number: 214,
          url: "https://github.com/acme/web/pull/214",
          state: "open",
          title: "Pricing page copy",
        },
      ],
      links: [
        {
          kind: "dispatch",
          label: "Draft headline options",
          state: "completed",
          url: null,
          automationId: null,
        },
        {
          kind: "automation",
          label: "Daily copy check",
          state: "active",
          url: null,
          automationId: "fake-2",
        },
        {
          kind: "automation",
          label: "Weekly inbox sweep",
          state: "active",
          url: null,
          automationId: "fake-missing",
        },
        {
          kind: "automation",
          label: "Monthly tidy",
          state: "active",
          url: null,
          automationId: "fake-quiet",
        },
      ],
    });
    expect(item.history).toEqual([
      {
        id: "e1",
        kind: "created",
        author: "atlas",
        authorKind: "bot",
        at: 1799913360000,
        text: "Created in Planned.",
      },
      {
        id: "e2",
        kind: "status",
        author: "atlas",
        authorKind: "bot",
        at: 1799920000000,
        text: "Planned → In progress",
      },
      {
        id: "e3",
        kind: "linked",
        author: "atlas",
        authorKind: "bot",
        at: 1799930000000,
        text: "Linked pr:acme/web#214",
      },
      {
        id: "e4",
        kind: "comment",
        author: "You",
        authorKind: "you",
        at: 1799940000000,
        text: "Keep it under eight words.",
      },
      {
        id: "e5",
        kind: "comment",
        author: "atlas",
        authorKind: "bot",
        at: 1799999700000,
        text: "**Both drafts** are ready in `drafts.md`.\n\nWhich headline? (Option A / Option B)",
      },
      {
        id: "e7",
        kind: "comment",
        author: "atlas",
        authorKind: "bot",
        at: 1799999730000,
        text: "**Both options** are drafted in `drafts.md`, and the short one fits the hero on one line. The long one reads better out loud but pushes the choices below the fold, so the hero needs more height and the call to action moves down on small screens.\n\n- Keep the short headline in the hero\n- Use the long one in the email\n- [ ] Check contrast on the new button\n- [x] Confirm the tracking plan\n\n```\nhero-short\nhero-long\n```\n\nSee [the draft PR](https://github.com/acme/web/pull/214) for both versions side by side, with screenshots from the last review round and the mobile fits noted inline.",
      },
      {
        id: "e6",
        kind: "status",
        author: "atlas",
        authorKind: "bot",
        at: 1799999760000,
        text: "In progress → Needs you: Waiting on your pick.",
      },
    ]);
  });
});

const envelope = (item: Record<string, unknown>, events?: unknown) =>
  JSON.stringify({
    ok: true,
    result: {
      item: { uid: "itm_9", status: "planned", ...item },
      ...(events === undefined ? {} : { events }),
    },
  });

const bot = { kind: "bot", botId: "bot_x", chatId: "fake" };

describe("parseItemDetail with partial data", () => {
  test("fills missing fields with nulls and empty lists", () => {
    const item = parseItemDetail(envelope({}));
    expect(item).toEqual({
      id: "itm_9",
      title: "Untitled",
      status: "planned",
      statusLabel: "Planned",
      number: null,
      owner: "unknown",
      assignee: null,
      changedAt: null,
      closeNote: null,
      doneMeans: null,
      description: null,
      dependencies: {
        prerequisites: [],
        unsatisfied: [],
        blockedBy: null,
        blockedLabel: null,
        loop: false,
        invalid: false,
        plainText: null,
        snoozed: false,
        readyNext: true,
      },
      questions: [],
      wait: null,
      workers: null,
      version: null,
      prs: [],
      links: [],
      history: [],
    });
  });

  test("names the owner as You and resolves bots named only in events", () => {
    const item = parseItemDetail(stdout("itm_102"));
    expect(item.assignee).toBe("You");
    expect(item.history.map((h) => [h.kind, h.author, h.text])).toEqual([
      ["created", "You", "Created in In progress."],
      ["reassigned", "Orca", "Reassigned from atlas to You: Needs a decision."],
    ]);
  });

  test("drops links without an http(s) url and keeps unknown event kinds", () => {
    const item = parseItemDetail(
      envelope(
        {
          links: [
            { kind: "pr", pr: { number: 1, url: "javascript:alert(1)" } },
            { kind: "note", ref: "note:1", url: "file:///etc/passwd" },
            { kind: "automation", ref: "automation:atm_42", name: "Nightly check", active: false },
            { kind: "automation", ref: "atm_99", name: "Bare ref check", active: true },
            { kind: "automation", ref: "not an automation ref", name: "Quiet one" },
          ],
        },
        [
          { id: "a", kind: "snoozed", actor: { kind: "bot", botId: "bot_unseen" }, at: 5 },
          {
            id: "b",
            kind: "edited",
            actor: { kind: "owner" },
            data: { fields: { doneMeans: {} } },
            at: 6,
          },
        ],
      ),
    );
    expect(item.prs).toEqual([]);
    expect(item.links).toEqual([
      { kind: "note", label: "note:1", state: null, url: null, automationId: null },
      {
        kind: "automation",
        label: "Nightly check",
        state: "paused",
        url: null,
        automationId: "atm_42",
      },
      {
        kind: "automation",
        label: "Bare ref check",
        state: "active",
        url: null,
        automationId: "atm_99",
      },
      { kind: "automation", label: "Quiet one", state: null, url: null, automationId: null },
    ]);

    // The rows the details modal can expand are exactly the automation links whose id parsed.
    const loadable = item.links.filter(
      (entry) => entry.kind === "automation" && entry.automationId !== null,
    );
    expect(loadable.map((entry) => entry.automationId)).toEqual(["atm_42", "atm_99"]);
    expect(item.history.map((h) => [h.kind, h.author, h.text])).toEqual([
      ["other", "Bot", "snoozed"],
      ["edited", "You", "Edited done means"],
    ]);
  });
});

describe("item numbers in the details", () => {
  const numberOf = (value: unknown) => parseItemDetail(envelope({ number: value })).number;

  test("reads the number from the CLI item", () => {
    expect(numberOf(42)).toBe(42);
    expect(itemLabel(parseItemDetail(stdout("itm_101")))).toBe("atlas #101");
  });

  test("a missing number reads as no number and shows no label", () => {
    const item = parseItemDetail(envelope({}));
    expect(item.number).toBeNull();
    expect(itemLabel(item)).toBeNull();
  });

  test.each([
    ["null", null],
    ["not a number", "42"],
  ])("a %s number reads as no number", (_, bad) => {
    expect(numberOf(bad)).toBeNull();
  });
});

describe("status mapping", () => {
  test.each([
    ["needs_you", "needs_you", "Needs you"],
    ["in-progress", "in_progress", "In progress"],
    ["WAITING", "waiting", "Waiting"],
    ["done", "done", "Done"],
    ["cancelled", "canceled", "Canceled"],
  ])("%s reads as %s (%s)", (raw, status, label) => {
    const item = parseItemDetail(envelope({ status: raw }));
    expect(item.status).toBe(status as typeof item.status);
    expect(item.statusLabel).toBe(label);
  });

  test("labels status changes with column titles", () => {
    const item = parseItemDetail(
      envelope({}, [
        { id: "a", kind: "status", actor: bot, data: { from: "waiting", to: "cancelled" }, at: 1 },
      ]),
    );
    expect(item.history[0]?.text).toBe("Waiting → Canceled");
  });
});

describe("history order", () => {
  test("sorts oldest first, keeps CLI order on ties, and drops events without a valid time", () => {
    const ev = (id: string, at: unknown) => ({
      id,
      kind: "commented",
      actor: bot,
      data: { text: id },
      at,
    });
    const item = parseItemDetail(
      envelope({}, [
        ev("c", 30),
        ev("a", 10),
        ev("b1", 20),
        ev("b2", 20),
        ev("bad", -1),
        ev("nan", "x"),
        ev("late", 9e15),
      ]),
    );
    expect(item.history.map((h) => h.id)).toEqual(["a", "b1", "b2", "c"]);
  });
});

describe("parseItemDetail rejects malformed replies", () => {
  test.each([
    ["not JSON", "<html>", /not JSON/],
    ["an array", "[]", /unexpected shape/],
    ["no ok flag", JSON.stringify({ result: {} }), /without a result/],
    ["no item", JSON.stringify({ ok: true, result: { events: [] } }), /without an item/],
    [
      "bad events",
      JSON.stringify({ ok: true, result: { item: { uid: "x", status: "done" }, events: {} } }),
      /event list/,
    ],
    ["no status", JSON.stringify({ ok: true, result: { item: { uid: "x" } } }), /known status/],
    [
      "a CLI error",
      JSON.stringify({ ok: false, error: { code: "boom", message: "It broke." } }),
      /It broke/,
    ],
  ])("%s", (_name, text, message) => {
    expect(() => parseItemDetail(text)).toThrow(ParseError);
    expect(() => parseItemDetail(text)).toThrow(message);
  });

  test("a missing item throws ItemNotFoundError", () => {
    const text = JSON.stringify({
      ok: false,
      error: { code: "not_found", message: "No such item." },
    });
    expect(() => parseItemDetail(text)).toThrow(ItemNotFoundError);
  });
});

describe("readDetailFixture", () => {
  const text = JSON.stringify(fixture);

  test("shifts every time so the item matches the card's time", () => {
    const item = readDetailFixture(text, "itm_101", 1799999760000 + 1000);
    expect(item.changedAt).toBe(1799999761000);
    expect(item.history.map((h) => h.at)).toEqual([
      1799913361000, 1799920001000, 1799930001000, 1799940001000, 1799999701000, 1799999731000,
      1799999761000,
    ]);
  });

  test("an unknown uid throws ItemNotFoundError", () => {
    expect(() => readDetailFixture(text, "itm_999", null)).toThrow(ItemNotFoundError);
    expect(() => readDetailFixture(text, "__proto__", null)).toThrow(ItemNotFoundError);
  });
});
