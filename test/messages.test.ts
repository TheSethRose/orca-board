import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BotMessage,
  isRecentMessage,
  type MessageCardRef,
  messageNamesCard,
  messageRouteLabel,
  messagesForCard,
  panelFilterForOpen,
  recentMessageCount,
  recentMessageCounts,
  splitMessageLines,
} from "../src/board";
import {
  createChatNameCache,
  fetchRecentMessages,
  MESSAGES_LIMIT,
  MessagesFetchError,
  parseInbox,
  readMessagesFixture,
  resolveMessageChatNames,
} from "../src/messages";
import type { Runner } from "../src/orca";

const NOW = 10_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const atlas54: MessageCardRef = { id: "itm_atlas_54", owner: "atlas", number: 54 };
const nova54: MessageCardRef = { id: "itm_nova_54", owner: "nova", number: 54 };
const eng37: MessageCardRef = { id: "itm_eng_37", owner: "Eng-Lead", number: 37 };
const atlas101: MessageCardRef = { id: "itm_101", owner: "atlas", number: 101 };
const pr54: MessageCardRef = { id: "itm_pr_54", owner: "PR", number: 54 };
const xatlas101: MessageCardRef = { id: "itm_xatlas_101", owner: "xatlas", number: 101 };
const bot202: MessageCardRef = { id: "itm_101bot_202", owner: "101-bot", number: 202 };
const nova202: MessageCardRef = { id: "itm_nova_202", owner: "nova", number: 202 };
const atlas202: MessageCardRef = { id: "itm_atlas_202", owner: "atlas", number: 202 };
const allCards = [atlas54, nova54, eng37, atlas101];

const message = (overrides: Partial<BotMessage>): BotMessage => ({
  id: "m1",
  from: "orca_session_id:sender",
  to: "orca_session_id:recipient",
  subject: "",
  body: "",
  at: NOW,
  type: "handoff",
  itemRefs: [],
  ...overrides,
});

const fullReply = (messages: unknown[]) => JSON.stringify({ ok: true, result: { messages } });

describe("parseInbox", () => {
  test("reads the full rows: handles, ISO time, whole body, string payload", () => {
    const [got] = parseInbox(
      fullReply([
        {
          id: "msg_1",
          from_handle: "orca_session_id:aaa",
          to_handle: "run:run_1",
          subject: "Hands over #37",
          body: "first\nsecond",
          type: "handoff",
          payload:
            '{"botItems":[{"uid":"itm_eng_37","number":37,"eventId":"e9"}],"itemOwner":{"name":"Eng-Lead"}}',
          created_at: "2026-01-15T12:50:00Z",
        },
      ]),
    );
    expect(got).toMatchObject({
      id: "msg_1",
      from: "orca_session_id:aaa",
      to: "run:run_1",
      subject: "Hands over #37",
      body: "first\nsecond",
      type: "handoff",
      at: Date.parse("2026-01-15T12:50:00Z"),
      itemRefs: [{ uid: "itm_eng_37", owner: "Eng-Lead", number: 37 }],
    });
  });

  test("reads the concise rows: from, optional to, object payload, no time", () => {
    const [got, bare] = parseInbox(
      fullReply([
        {
          id: "msg_2",
          from: "atlas",
          subject: "Note",
          body: "preview… (truncated; --full)",
          handled: false,
          payload: { botItems: [{ uid: "itm_101", number: 101 }], itemOwner: { name: "atlas" } },
        },
        {
          id: "msg_3",
          from: "nova",
          to: "atlas",
          subject: "Other",
          body: "hi",
          payload: { botRequest: { from: "Chief" } },
        },
      ]),
    );
    expect(got).toMatchObject({
      from: "atlas",
      to: null,
      at: null,
      itemRefs: [{ uid: "itm_101", owner: "atlas", number: 101 }],
    });
    expect(bare?.itemRefs).toEqual([]);
  });

  test("reads the sender name a botAnswer or botRequest payload carries", () => {
    const [answered, requested] = parseInbox(
      fullReply([
        {
          id: "msg_ans",
          from_handle: "orca_session_id:296f876f-dd04-4f15-bff0-f72c5533a688",
          to_handle: "orca_session_id:2b8e48be-3fdb-4114-8705-76bfab1410cb",
          subject: "Re: Cancel CLI-gaps card and plan board card drag, status, and owner changes",
          body: "the new card is planned",
          type: "status",
          payload: JSON.stringify({ botAnswer: { from: "Eng-Lead", answers: "your handoff" } }),
          created_at: "2026-01-15T12:50:00Z",
        },
        {
          id: "msg_req",
          from: "orca_session_id:fa0c314a-e628-4e11-8dc1-072a2c2cc31f",
          subject: "Question: did it land?",
          body: "preview",
          payload: { botRequest: { from: "Chief", kind: "question: answer it" } },
        },
      ]),
    );
    expect(answered?.fromName).toBe("Eng-Lead");
    // The payload names no recipient, and the raw handles stay for internal use.
    expect(answered?.toName).toBeUndefined();
    expect(answered?.from).toBe("orca_session_id:296f876f-dd04-4f15-bff0-f72c5533a688");
    expect(requested?.fromName).toBe("Chief");
  });

  test("an itemOwner payload name is not read as a sender or recipient name", () => {
    const [got] = parseInbox(
      fullReply([
        {
          id: "msg_items",
          from_handle: "structworker_265a006c-6e62-4763-9e60-e4773c1593ca",
          to_handle: "orca_session_id:fa0c314a-e628-4e11-8dc1-072a2c2cc31f",
          subject: "item linked",
          body: "linked",
          payload:
            '{"botItems":[{"uid":"itm_1","number":81,"kind":"linked"}],"itemOwner":{"name":"Chief"}}',
          created_at: "2026-01-15T12:50:00Z",
        },
      ]),
    );
    expect(got?.fromName).toBeUndefined();
    expect(got?.toName).toBeUndefined();
    expect(got?.itemRefs).toEqual([{ uid: "itm_1", owner: "Chief", number: 81 }]);
  });

  test("sorts newest first with timeless rows last and skips rows with no id", () => {
    const got = parseInbox(
      fullReply([
        { id: "old", from: "a", subject: "old", body: "", created_at: "2026-01-15T10:00:00Z" },
        { id: "timeless", from: "a", subject: "timeless", body: "" },
        { subject: "no id", body: "" },
        "not a row",
        { id: "new", from: "a", subject: "new", body: "", created_at: "2026-01-15T12:00:00Z" },
      ]),
    );
    expect(got.map((item) => item.id)).toEqual(["new", "old", "timeless"]);
  });

  test("a CLI error reply throws a fixed sentence with no CLI text", () => {
    const stdout = JSON.stringify({
      ok: false,
      error: { code: "runtime_error", message: "SECRET CLI TEXT" },
    });
    expect(() => parseInbox(stdout)).toThrow("The Orca CLI could not list messages.");
    try {
      parseInbox(stdout);
    } catch (error) {
      expect((error as Error).message).not.toContain("SECRET");
    }
    expect(() => parseInbox("not json")).toThrow();
    expect(() => parseInbox(JSON.stringify({ ok: true, result: {} }))).toThrow();
  });
});

describe("readMessagesFixture", () => {
  test("shifts the newest message to a few minutes ago and keeps the gaps", () => {
    const text = fullReply([
      { id: "a", subject: "a", body: "", created_at: "2026-01-15T12:50:00Z" },
      { id: "b", subject: "b", body: "", created_at: "2026-01-15T11:50:00Z" },
      { id: "c", subject: "c", body: "" },
    ]);
    const got = readMessagesFixture(text, NOW);
    expect(got[0]?.at).toBe(NOW - 4 * 60_000);
    expect(got[1]?.at).toBe(NOW - 4 * 60_000 - HOUR);
    expect(got[2]?.at).toBeNull();
  });
});

describe("the naming rule", () => {
  test("a structured uid names its card even when the text points at another card", () => {
    const got = message({
      subject: "nova #54",
      itemRefs: [{ uid: "itm_atlas_54", owner: "nova", number: 999 }],
    });
    expect(messageNamesCard(got, atlas54, allCards)).toBe(true);
    expect(messageNamesCard(got, nova54, allCards)).toBe(false);
  });

  test("one mixed structured ref matches only its uid card, never the number's bot", () => {
    const got = message({
      itemRefs: [{ uid: "itm_atlas_54", owner: "nova", number: 54 }],
    });
    expect(messageNamesCard(got, atlas54, allCards)).toBe(true);
    expect(messageNamesCard(got, nova54, allCards)).toBe(false);
  });

  test("a structured bot and number match without a uid", () => {
    const got = message({ itemRefs: [{ uid: null, owner: "Eng-Lead", number: 37 }] });
    expect(messageNamesCard(got, eng37, allCards)).toBe(true);
    expect(messageNamesCard(got, atlas54, allCards)).toBe(false);
  });

  test("structured references decide alone: text naming this card does not count", () => {
    const got = message({
      body: "atlas #54 is also mentioned",
      itemRefs: [{ uid: "itm_eng_37", owner: "Eng-Lead", number: 37 }],
    });
    expect(messageNamesCard(got, atlas54, allCards)).toBe(false);
    expect(messageNamesCard(got, eng37, allCards)).toBe(true);
  });

  test("a structured bare number counts only when the number is unique to one card", () => {
    const unique = message({ itemRefs: [{ uid: null, owner: null, number: 101 }] });
    expect(messageNamesCard(unique, atlas101, allCards)).toBe(true);
    const ambiguous = message({ itemRefs: [{ uid: null, owner: null, number: 54 }] });
    expect(messageNamesCard(ambiguous, atlas54, allCards)).toBe(false);
    expect(messageNamesCard(ambiguous, nova54, allCards)).toBe(false);
  });

  test.each([
    ["Eng-Lead #37 is ready", eng37],
    ["[Eng-Lead #37](item:37)", eng37],
    ["eng-lead #37 is ready", eng37],
    ["nova #54 confirmed", nova54],
  ])("qualified bot and number text names its card: %s", (body, card) => {
    expect(messageNamesCard(message({ body }), card as MessageCardRef, allCards)).toBe(true);
  });

  test("a qualified reference to another bot never counts for this bot's same number", () => {
    const got = message({ body: "nova #54 confirmed" });
    expect(messageNamesCard(got, atlas54, allCards)).toBe(false);
  });

  test("the number inside another bot's qualified reference is not re-read as bare", () => {
    const got = message({ body: "nova #101 is a different card" });
    expect(messageNamesCard(got, atlas101, allCards)).toBe(false);
  });

  test("Eng-Lead item:37 and Eng-Lead item 37 name Eng-Lead #37", () => {
    expect(messageNamesCard(message({ subject: "Eng-Lead item:37" }), eng37, allCards)).toBe(true);
    expect(
      messageNamesCard(message({ body: "about Eng-Lead item 37 today" }), eng37, allCards),
    ).toBe(true);
  });

  test("a bare number counts only when exactly one loaded card holds it", () => {
    expect(messageNamesCard(message({ subject: "Re: (#101)" }), atlas101, allCards)).toBe(true);
    expect(messageNamesCard(message({ subject: "item:101" }), atlas101, allCards)).toBe(true);
    expect(messageNamesCard(message({ subject: "About #54" }), atlas54, allCards)).toBe(false);
    expect(messageNamesCard(message({ subject: "About #54" }), nova54, allCards)).toBe(false);
    expect(messageNamesCard(message({ body: "item:54 update" }), atlas54, allCards)).toBe(false);
    expect(messageNamesCard(message({ body: "item:54 update" }), nova54, allCards)).toBe(false);
  });

  test("the sender handle is not bot context for a bare number", () => {
    const got = message({ from: "atlas", subject: "Quick note #54" });
    expect(messageNamesCard(got, atlas54, allCards)).toBe(false);
  });

  test("PR references are not item references", () => {
    const got = message({ body: "PR #37 merged, see acme/web#37" });
    expect(messageNamesCard(got, eng37, allCards)).toBe(false);
  });

  test("the card uid in the text names the card", () => {
    const got = message({ body: "see itm_eng_37 for the details" });
    expect(messageNamesCard(got, eng37, allCards)).toBe(true);
    expect(messageNamesCard(got, atlas54, allCards)).toBe(false);
  });

  test("a number inside a Markdown link destination is not a card reference", () => {
    expect(
      messageNamesCard(
        message({ body: "[the guide](https://example.com/docs #101)" }),
        atlas101,
        allCards,
      ),
    ).toBe(false);
    expect(
      messageNamesCard(
        message({ body: "[notes](https://example.com/repo#101)" }),
        atlas101,
        allCards,
      ),
    ).toBe(false);
  });

  test("a bot name that is only the suffix of another word does not count", () => {
    expect(messageNamesCard(message({ body: "notatlas #54 shipped" }), atlas54, allCards)).toBe(
      false,
    );
    expect(messageNamesCard(message({ body: "see xatlas #54" }), atlas54, allCards)).toBe(false);
  });

  test("a uid prefix inside a longer id does not count, a whole uid token does", () => {
    expect(messageNamesCard(message({ body: "see itm_1010 in the log" }), atlas101, allCards)).toBe(
      false,
    );
    expect(messageNamesCard(message({ body: "see xitm_101 in the log" }), atlas101, allCards)).toBe(
      false,
    );
    expect(messageNamesCard(message({ body: "see itm_101." }), atlas101, allCards)).toBe(true);
  });

  test("pull request prose does not badge the card", () => {
    expect(messageNamesCard(message({ body: "Pull request #37 merged" }), eng37, allCards)).toBe(
      false,
    );
    expect(messageNamesCard(message({ subject: "pull request #101" }), atlas101, allCards)).toBe(
      false,
    );
  });

  test("a uid inside a parenthesized link destination with balanced parens does not count", () => {
    expect(
      messageNamesCard(
        message({ body: "[notes](https://example.com/view_(old)/itm_101)" }),
        atlas101,
        allCards,
      ),
    ).toBe(false);
    expect(
      messageNamesCard(message({ body: "see itm_101 in the report" }), atlas101, allCards),
    ).toBe(true);
  });

  test("an escaped parenthesis does not end a link destination early", () => {
    expect(
      messageNamesCard(
        message({ body: "[notes](https://example.com/a\\)b/itm_101)" }),
        atlas101,
        allCards,
      ),
    ).toBe(false);
    expect(
      messageNamesCard(
        message({ body: "[guide](https://example.com/a\\)b #101)" }),
        atlas101,
        allCards,
      ),
    ).toBe(false);
    expect(
      messageNamesCard(message({ body: "see itm_101 in the report" }), atlas101, allCards),
    ).toBe(true);
  });

  test("an escaped backslash pair leaves the following paren real in a destination", () => {
    expect(
      messageNamesCard(
        message({ body: "[notes](https://example.com/a\\\\(b)/itm_101)" }),
        atlas101,
        allCards,
      ),
    ).toBe(false);
    expect(
      messageNamesCard(message({ body: "see itm_101 in the report" }), atlas101, allCards),
    ).toBe(true);
  });

  test("a uid inside a bare URL token does not count, standalone prose uid does", () => {
    expect(
      messageNamesCard(
        message({ body: "see https://example.com/gallery/itm_101 for the shot" }),
        atlas101,
        allCards,
      ),
    ).toBe(false);
    expect(
      messageNamesCard(
        message({ body: "see https://example.com/a\\)b/itm_101 now" }),
        atlas101,
        allCards,
      ),
    ).toBe(false);
    expect(
      messageNamesCard(message({ body: "the shot is itm_101 in prose" }), atlas101, allCards),
    ).toBe(true);
  });

  test("a bare URL in link text ends at the bracket, the following reference is prose", () => {
    const cards = [atlas101, nova202];
    const got = message({ body: "[https://example.test/itm_101]#202" });
    expect(messageNamesCard(got, nova202, cards)).toBe(true);
    expect(messageNamesCard(got, atlas101, cards)).toBe(false);
  });

  test("a destination with a space inside is masked whole despite URL link text", () => {
    expect(
      messageNamesCard(
        message({ body: "[see https://example.test/notes](https://example.test/shot #101)" }),
        atlas101,
        allCards,
      ),
    ).toBe(false);
  });

  test("qualified matching does not cross a masked URL", () => {
    const got = message({ body: "atlas https://example.test/notes #202" });
    const both = [atlas202, nova202];
    expect(messageNamesCard(got, atlas202, both)).toBe(false);
    expect(messageNamesCard(got, nova202, both)).toBe(false);
    expect(messageNamesCard(got, atlas202, [atlas202])).toBe(true);
  });

  test("a uid glued after a qualified number does not badge its card", () => {
    const cards = [atlas101, nova202];
    const got = message({ body: "atlas #101itm_nova_202" });
    expect(messageNamesCard(got, nova202, cards)).toBe(false);
    expect(messageNamesCard(got, atlas101, cards)).toBe(true);
  });

  test("an unmatched opener in a bare URL leaves the following reference as prose", () => {
    const cards = [atlas101, nova202];
    expect(
      messageNamesCard(
        message({ body: "notes at https://example.test/notes(#202 today" }),
        nova202,
        cards,
      ),
    ).toBe(true);
    expect(
      messageNamesCard(message({ body: "see https://example.test/notes(#202" }), nova202, cards),
    ).toBe(true);
    expect(
      messageNamesCard(
        message({ body: "notes at https://example.test/notes(#202 today" }),
        atlas101,
        cards,
      ),
    ).toBe(false);
  });

  test("a destination at end of text and before a genuine reference masks exactly its span", () => {
    expect(
      messageNamesCard(
        message({ body: "see [notes](https://example.test/itm_101)" }),
        atlas101,
        allCards,
      ),
    ).toBe(false);
    const cards = [atlas101, nova202];
    const got = message({ body: "[notes](https://example.test/page)#202" });
    expect(messageNamesCard(got, nova202, cards)).toBe(true);
    expect(messageNamesCard(got, atlas101, cards)).toBe(false);
  });

  test("masked pull request prose cannot join surrounding tokens into a qualified pair", () => {
    const ambiguous = message({ body: "atlas PR #99 #202" });
    const both202 = [atlas202, nova202];
    expect(messageNamesCard(ambiguous, atlas202, both202)).toBe(false);
    expect(messageNamesCard(ambiguous, nova202, both202)).toBe(false);
    // Original-text reading: the PR span masks "PR #99" only; the following 101 stands
    // alone with no # or item: attached (the word "item" sits across the masked span),
    // so it is no bare reference at all, in either card order.
    const item101 = message({ body: "item PR #99 101" });
    for (const cards of [[atlas101], [atlas101, nova202], [nova202, atlas101]]) {
      expect(messageNamesCard(item101, atlas101, cards)).toBe(false);
    }
  });

  test("a digit-glued uid after pull request prose stays inside the mask", () => {
    const cards = [atlas101, nova202];
    const got = message({ body: "PR #99itm_nova_202" });
    expect(messageNamesCard(got, nova202, cards)).toBe(false);
    expect(messageNamesCard(got, atlas101, cards)).toBe(false);
  });

  test("atlas #101-bot #202 reads the same in both bot orders", () => {
    const got = message({ body: "atlas #101-bot #202" });
    for (const cards of [
      [atlas101, bot202, nova202],
      [nova202, bot202, atlas101],
      [bot202, nova202, atlas101],
    ]) {
      // Original-text reading: atlas #101 is accepted at the start, 101-bot #202 is
      // accepted after its # boundary, and the blanked spans leave no bare #202.
      expect(messageNamesCard(got, atlas101, cards)).toBe(true);
      expect(messageNamesCard(got, bot202, cards)).toBe(true);
      expect(messageNamesCard(got, nova202, cards)).toBe(false);
    }
  });

  test("xatlas #101 badges only xatlas's card in both processing orders", () => {
    const got = message({ body: "xatlas #101 shipped" });
    for (const cards of [
      [atlas101, xatlas101],
      [xatlas101, atlas101],
    ]) {
      expect(messageNamesCard(got, xatlas101, cards)).toBe(true);
      expect(messageNamesCard(got, atlas101, cards)).toBe(false);
    }
  });

  test("a glued bot suffix keeps its number out of bare matching, a standalone number counts", () => {
    expect(messageNamesCard(message({ body: "xatlas #101 shipped" }), atlas101, allCards)).toBe(
      false,
    );
    expect(messageNamesCard(message({ body: "see #101 shipped" }), atlas101, allCards)).toBe(true);
  });

  test("PR prose never badges a card even when a bot is named PR", () => {
    const cards = [pr54, atlas101];
    expect(messageNamesCard(message({ body: "PR #54 merged" }), pr54, cards)).toBe(false);
    expect(messageNamesCard(message({ body: "Pull request #54 merged" }), pr54, cards)).toBe(false);
    expect(messageNamesCard(message({ body: "PR item:54 ready" }), pr54, cards)).toBe(true);
  });

  test("genuine standalone references still match", () => {
    expect(messageNamesCard(message({ body: "fixed in #101 today" }), atlas101, allCards)).toBe(
      true,
    );
    expect(
      messageNamesCard(message({ body: "tracker item:101 updated" }), atlas101, allCards),
    ).toBe(true);
    expect(messageNamesCard(message({ body: "atlas #101 is done" }), atlas101, allCards)).toBe(
      true,
    );
  });

  test("plain text with no reference names nothing", () => {
    const got = message({ subject: "Lunch?", body: "No card mentioned here." });
    for (const card of allCards) expect(messageNamesCard(got, card, allCards)).toBe(false);
  });
});

describe("the 24-hour window", () => {
  test("exactly 24 hours counts, older does not, and future timestamps never count", () => {
    expect(isRecentMessage(NOW - DAY, NOW)).toBe(true);
    expect(isRecentMessage(NOW - DAY - 1, NOW)).toBe(false);
    expect(isRecentMessage(NOW + 30_000, NOW)).toBe(false);
    expect(isRecentMessage(NOW + 120_000, NOW)).toBe(false);
    expect(isRecentMessage(null, NOW)).toBe(false);
  });

  test("a future-dated naming message does not count toward the badge", () => {
    const got = [message({ body: "Eng-Lead #37", at: NOW + 30_000 })];
    expect(recentMessageCount(got, eng37, allCards, NOW)).toBe(0);
  });

  test("recentMessageCount uses the naming rule and the window together", () => {
    const named = { body: "Eng-Lead #37" };
    const got = [
      message({ ...named, at: NOW - DAY }),
      message({ id: "m2", ...named, at: NOW - DAY - 1 }),
      message({ id: "m3", ...named, at: null }),
      message({ id: "m4", body: "atlas #54", at: NOW - 2 * DAY }),
    ];
    expect(recentMessageCount(got, eng37, allCards, NOW)).toBe(1);
    expect(recentMessageCount(got, atlas54, allCards, NOW)).toBe(0);
  });

  test("recentMessageCounts keys counts by card id and omits zero counts", () => {
    const got = [
      message({ body: "Eng-Lead #37", at: NOW }),
      message({ id: "m2", body: "Eng-Lead #37", at: NOW - HOUR }),
      message({ id: "m3", body: "nova #54", at: NOW }),
    ];
    const counts = recentMessageCounts(got, allCards, NOW);
    expect(counts.get("itm_eng_37")).toBe(2);
    expect(counts.get("itm_nova_54")).toBe(1);
    expect(counts.has("itm_atlas_54")).toBe(false);
  });
});

describe("messagesForCard and preview lines", () => {
  test("returns only naming messages, newest first, with no time window", () => {
    const got = [
      message({ id: "old", body: "Eng-Lead #37", at: NOW - 3 * DAY }),
      message({ id: "other", body: "atlas #54", at: NOW }),
      message({ id: "new", body: "Eng-Lead #37", at: NOW - HOUR }),
    ];
    expect(messagesForCard(got, eng37, allCards).map((item) => item.id)).toEqual(["new", "old"]);
  });

  test("splits lines on LF and CRLF, with an empty body holding no lines", () => {
    expect(splitMessageLines("a\nb\nc\nd")).toEqual(["a", "b", "c", "d"]);
    expect(splitMessageLines("a\r\nb")).toEqual(["a", "b"]);
    expect(splitMessageLines("")).toEqual([]);
  });
});

describe("panelFilterForOpen", () => {
  test("opening from the header always starts unfiltered", () => {
    expect(panelFilterForOpen("header", eng37)).toBeNull();
    expect(panelFilterForOpen("header", null)).toBeNull();
  });

  test("opening from a card badge filters to that card", () => {
    expect(panelFilterForOpen("badge", eng37)).toBe(eng37);
    expect(panelFilterForOpen("badge", null)).toBeNull();
  });
});

describe("messageRouteLabel", () => {
  const ENG = "orca_session_id:296f876f-dd04-4f15-bff0-f72c5533a688";
  const CHIEF = "orca_session_id:2b8e48be-3fdb-4114-8705-76bfab1410cb";
  const UUID_SHAPE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  test("known sender and recipient names show, with no session id or UUID", () => {
    const label = messageRouteLabel(
      message({ from: ENG, to: CHIEF, fromName: "Eng-Lead", toName: "Chief" }),
    );
    expect(label).toBe("Eng-Lead → Chief");
    expect(label).not.toContain("orca_session_id");
    expect(label).not.toMatch(UUID_SHAPE);
  });

  test("a pre-existing stored heading of two session ids reads as another bot", () => {
    const label = messageRouteLabel(message({ from: ENG, to: CHIEF }));
    expect(label).toBe("Another bot");
    expect(label).not.toMatch(UUID_SHAPE);
  });

  test("plain name handles show as themselves", () => {
    expect(messageRouteLabel(message({ from: "nova", to: "atlas" }))).toBe("nova → atlas");
    expect(messageRouteLabel(message({ from: "Chief", to: "Eng-Lead" }))).toBe("Chief → Eng-Lead");
  });

  test("an unknown recipient is left off; an unknown sender reads as another bot", () => {
    expect(messageRouteLabel(message({ from: ENG, to: CHIEF, fromName: "Eng-Lead" }))).toBe(
      "Eng-Lead",
    );
    expect(messageRouteLabel(message({ from: ENG, to: CHIEF, toName: "Chief" }))).toBe(
      "Another bot → Chief",
    );
  });

  test("worker and run handles are never names", () => {
    const label = messageRouteLabel(
      message({
        from: "structworker_265a006c-6e62-4763-9e60-e4773c1593ca",
        to: "run:run_4ad1b90b4829",
      }),
    );
    expect(label).toBe("Another bot");
    expect(label).not.toMatch(UUID_SHAPE);
  });

  test("no recipient shows the sender side only", () => {
    expect(messageRouteLabel(message({ from: ENG, to: null, fromName: "Eng-Lead" }))).toBe(
      "Eng-Lead",
    );
    expect(messageRouteLabel(message({ from: ENG, to: null }))).toBe("Another bot");
    expect(messageRouteLabel(message({ from: "Unknown", to: null }))).toBe("Another bot");
  });

  test("a self-addressed message names that bot once", () => {
    expect(
      messageRouteLabel(
        message({ from: ENG, to: CHIEF, fromName: "Eng-Lead", toName: "Eng-Lead" }),
      ),
    ).toBe("Eng-Lead");
  });

  test("a handle-shaped known name never wins over a plain handle or the fallback", () => {
    expect(messageRouteLabel(message({ from: "nova", to: null, fromName: ENG }))).toBe("nova");
    expect(messageRouteLabel(message({ from: ENG, to: null, fromName: CHIEF }))).toBe(
      "Another bot",
    );
  });
});

describe("fetchRecentMessages", () => {
  const reply = fullReply([
    { id: "m", subject: "s", body: "b", created_at: "2026-01-15T12:00:00Z" },
  ]);

  test("runs the read-only inbox command with --full and parses it", async () => {
    const seen: string[][] = [];
    const run: Runner = async (args) => {
      seen.push(args);
      return { stdout: reply, stderr: "", code: 0 };
    };
    const got = await fetchRecentMessages(run);
    expect(seen).toEqual([
      ["orchestration", "inbox", "--json", "--full", "--limit", String(MESSAGES_LIMIT)],
    ]);
    expect(got.map((item) => item.id)).toEqual(["m"]);
  });

  test("a spawn failure carries only a safe code, never CLI text", async () => {
    const failure = new Error("spawn /secret/path/orca ENOENT") as Error & { code?: string };
    failure.code = "ENOENT";
    const run: Runner = async () => {
      throw failure;
    };
    const error = await fetchRecentMessages(run).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MessagesFetchError);
    expect((error as MessagesFetchError).code).toBe("ENOENT");
    expect((error as Error).message).toBe("Could not load messages.");
    expect((error as Error).message).not.toContain("secret");
  });

  test("a non-zero exit and a bad reply are sanitized failures", async () => {
    const failing: Runner = async () => ({ stdout: "SECRET_INBOX_TEXT", stderr: "", code: 1 });
    const failedError = await fetchRecentMessages(failing).catch((caught: unknown) => caught);
    expect(failedError).toBeInstanceOf(MessagesFetchError);
    expect((failedError as MessagesFetchError).code).toBe("cli_failed");

    const badReply: Runner = async () => ({ stdout: "SECRET_INBOX_TEXT", stderr: "", code: 0 });
    const badError = await fetchRecentMessages(badReply).catch((caught: unknown) => caught);
    expect(badError).toBeInstanceOf(MessagesFetchError);
    expect((badError as MessagesFetchError).code).toBe("bad_reply");
    expect((badError as Error).message).not.toContain("SECRET");
  });

  const ENG_SESSION = "296f876f-dd04-4f15-bff0-f72c5533a688";
  const CHIEF_SESSION = "2b8e48be-3fdb-4114-8705-76bfab1410cb";
  const OTHER_SESSION = "11111111-2222-4333-8444-555555555555";
  const handleReply = fullReply([
    {
      id: "m-known",
      from_handle: `orca_session_id:${ENG_SESSION}`,
      to_handle: `orca_session_id:${CHIEF_SESSION}`,
      subject: "Re: Cancel CLI-gaps card and plan board card drag, status, and owner changes",
      body: "the new card is planned",
      type: "status",
      payload: JSON.stringify({ botAnswer: { from: "Eng-Lead" } }),
      created_at: "2026-01-15T12:00:00Z",
    },
    {
      id: "m-chats",
      from_handle: `orca_session_id:${ENG_SESSION}`,
      to_handle: `orca_session_id:${CHIEF_SESSION}`,
      subject: "second",
      body: "second body",
      type: "handoff",
      created_at: "2026-01-15T11:00:00Z",
    },
    {
      id: "m-unknown",
      from_handle: `orca_session_id:${OTHER_SESSION}`,
      to_handle: "run:run_4ad1b90b4829",
      subject: "third",
      body: "third body",
      type: "worker_done",
      created_at: "2026-01-15T10:00:00Z",
    },
  ]);

  const namingRunner =
    (seen: string[][]): Runner =>
    async (args) => {
      seen.push([...args]);
      if (args[0] === "orchestration") return { stdout: handleReply, stderr: "", code: 0 };
      if (args[0] === "bot" && args[1] === "list") {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { bots: [{ name: "Chief" }, { name: "Eng-Lead" }] },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "bot" && args[1] === "chats") {
        const bot = args[args.indexOf("--bot") + 1];
        const chats =
          bot === "Eng-Lead"
            ? [{ id: ENG_SESSION }]
            : bot === "Chief"
              ? [{ id: CHIEF_SESSION }]
              : [];
        return { stdout: JSON.stringify({ ok: true, result: { chats } }), stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "unexpected call", code: 1 };
    };

  test("session handles are named from the payload and each bot's chats", async () => {
    const seen: string[][] = [];
    const got = await fetchRecentMessages(namingRunner(seen));
    const byId = new Map(got.map((item) => [item.id, item]));
    // Payload name for the sender, chat-list name for the Chief recipient session.
    expect(byId.get("m-known")).toMatchObject({ fromName: "Eng-Lead", toName: "Chief" });
    expect(byId.get("m-known")?.from).toBe(`orca_session_id:${ENG_SESSION}`);
    expect(byId.get("m-chats")).toMatchObject({ fromName: "Eng-Lead", toName: "Chief" });
    // A session no bot's chat list holds, and a run handle, stay unnamed.
    expect(byId.get("m-unknown")?.fromName).toBeUndefined();
    expect(byId.get("m-unknown")?.toName).toBeUndefined();
    expect(seen).toContainEqual(["bot", "list", "--json"]);
    expect(seen).toContainEqual(["bot", "chats", "--bot", "Eng-Lead", "--json"]);
    expect(seen).toContainEqual(["bot", "chats", "--bot", "Chief", "--json"]);
  });

  test("rows with plain name handles make no naming reads", async () => {
    const seen: string[][] = [];
    const plainReply = fullReply([
      {
        id: "m-plain",
        from_handle: "nova",
        to_handle: "atlas",
        subject: "s",
        body: "b",
        created_at: "2026-01-15T12:00:00Z",
      },
    ]);
    const run: Runner = async (args) => {
      seen.push([...args]);
      return { stdout: plainReply, stderr: "", code: 0 };
    };
    const got = await fetchRecentMessages(run);
    expect(got.map((item) => item.id)).toEqual(["m-plain"]);
    expect(seen).toEqual([
      ["orchestration", "inbox", "--json", "--full", "--limit", String(MESSAGES_LIMIT)],
    ]);
  });

  test("a naming failure leaves the inbox messages standing, payload names kept", async () => {
    const run: Runner = async (args) => {
      if (args[0] === "orchestration") return { stdout: handleReply, stderr: "", code: 0 };
      throw new Error("spawn /secret/orca ENOENT");
    };
    const got = await fetchRecentMessages(run);
    const known = got.find((item) => item.id === "m-known");
    expect(known?.fromName).toBe("Eng-Lead");
    expect(known?.toName).toBeUndefined();
    // The same best-effort rule holds when chats fail after the bot list lands.
    const chatsFail: Runner = async (args) => {
      if (args[0] === "orchestration") return { stdout: handleReply, stderr: "", code: 0 };
      if (args[1] === "list") {
        return {
          stdout: JSON.stringify({ ok: true, result: { bots: [{ name: "Chief" }] } }),
          stderr: "",
          code: 0,
        };
      }
      return { stdout: "", stderr: "boom", code: 1 };
    };
    const named = await resolveMessageChatNames(chatsFail, parseInbox(handleReply));
    expect(named.find((item) => item.id === "m-known")?.toName).toBeUndefined();
  });

  const chatReads = (seen: string[][]) => seen.filter((args) => args[1] === "chats").length;

  test("chat names are kept for 10 minutes, then read again", async () => {
    const seen: string[][] = [];
    const chatNames = createChatNameCache();
    const run = namingRunner(seen);
    const first = await fetchRecentMessages(run, { chatNames });
    expect(chatReads(seen)).toBe(2);
    // One chat in the reply belongs to no bot. It must not cause a reread by itself.
    expect(await fetchRecentMessages(run, { chatNames })).toEqual(first);
    expect(chatReads(seen)).toBe(2);
    expect(seen.filter((args) => args[1] === "list")).toHaveLength(1);
    chatNames.readAt -= 10 * 60_000;
    expect(await fetchRecentMessages(run, { chatNames })).toEqual(first);
    expect(chatReads(seen)).toBe(4);
  });

  test("an unknown chat rereads the names at once", async () => {
    const seen: string[][] = [];
    const chatNames = createChatNameCache();
    const run = namingRunner(seen);
    const messages = parseInbox(handleReply);
    const engOnly = messages.map((message) => ({
      ...message,
      from: `orca_session_id:${ENG_SESSION}`,
      to: null,
    }));
    await resolveMessageChatNames(run, engOnly, undefined, chatNames);
    expect(chatReads(seen)).toBe(2);
    await resolveMessageChatNames(run, messages, undefined, chatNames);
    expect(chatReads(seen)).toBe(4);
  });

  for (const [label, bad] of [
    ["fails", { stdout: "", stderr: "boom", code: 1 }],
    ["is malformed", { stdout: "{}", stderr: "", code: 0 }],
  ] as const) {
    test(`a chat read that ${label} is tried again on the next call`, async () => {
      const seen: string[][] = [];
      const chatNames = createChatNameCache();
      const good = namingRunner(seen);
      const chiefBad: Runner = async (args) => {
        const reply = await good(args);
        return args[1] === "chats" && args.includes("Chief") ? bad : reply;
      };
      const toName = (messages: BotMessage[]) =>
        messages.find((message) => message.id === "m-chats")?.toName;
      expect(toName(await fetchRecentMessages(chiefBad, { chatNames }))).toBeUndefined();
      expect(toName(await fetchRecentMessages(good, { chatNames }))).toBe("Chief");
      expect(chatReads(seen)).toBe(4);
      // A later failure keeps the names already known and still retries.
      chatNames.readAt = 0;
      expect(toName(await fetchRecentMessages(chiefBad, { chatNames }))).toBe("Chief");
      await fetchRecentMessages(good, { chatNames });
      expect(chatReads(seen)).toBe(8);
    });
  }
});

/** One request with an exact Host header (fetch would rewrite it). */
function call(
  port: number,
  path: string,
  host = `127.0.0.1:${port}`,
  method = "GET",
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host } }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function spawnServer(
  port: number,
  env: Record<string, string>,
): Promise<ReturnType<typeof Bun.spawn>> {
  const server = Bun.spawn(["bun", "src/server.ts"], {
    env: { ...process.env, PORT: String(port), ...env },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
  let out = "";
  while (!out.includes("orca-board on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`server exited: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return server;
}

describe("GET /api/messages in fixture mode", () => {
  const PORT = 47_000 + Math.floor(Math.random() * 1_000);
  let server: ReturnType<typeof Bun.spawn>;

  beforeAll(async () => {
    server = await spawnServer(PORT, {
      ORCA_BOARD_FIXTURE: "fixtures/items.json",
      // A CLI that cannot run proves fixture mode never calls it.
      ORCA_CLI: "/nonexistent/orca",
    });
  });

  afterAll(() => {
    server.kill();
  });

  test("serves the fixture messages newest first with shifted times", async () => {
    const { status, body } = await call(PORT, "/api/messages");
    expect(status).toBe(200);
    const json = JSON.parse(body);
    expect(json.ok).toBe(true);
    expect(json.messages.map((item: BotMessage) => item.id)).toEqual([
      "msg_fix_atlas_102",
      "msg_fix_quill_301",
      "msg_fix_eng_37",
      "msg_fix_nova_201",
      "msg_fix_wrong_bot",
      "msg_fix_old_303",
    ]);
    const now = Date.now();
    expect(now - json.messages[0].at).toBeGreaterThan(3 * 60_000);
    expect(now - json.messages[0].at).toBeLessThan(6 * 60_000);
    expect(now - json.messages[5].at).toBeGreaterThan(DAY);
    expect(json.messages[1].itemRefs).toEqual([{ uid: "itm_301", owner: "quill", number: 301 }]);
    expect(json.messages[0].body.split("\n")).toHaveLength(5);
  });

  test("rejects a foreign host", async () => {
    const { status } = await call(PORT, "/api/messages", `evil.example:${PORT}`);
    expect(status).toBe(403);
  });
});

describe("GET /api/messages with a stub CLI", () => {
  const PORT = 48_000 + Math.floor(Math.random() * 1_000);
  const FAIL_PORT = 49_000 + Math.floor(Math.random() * 1_000);
  let server: ReturnType<typeof Bun.spawn>;
  let failServer: ReturnType<typeof Bun.spawn>;
  let logPath: string;

  const canned = JSON.stringify({
    ok: true,
    result: {
      messages: [
        {
          id: "msg_stub",
          from_handle: "nova",
          to_handle: "atlas",
          subject: "Stub note",
          body: "from the stub",
          type: "handoff",
          created_at: "2026-01-15T12:00:00Z",
        },
      ],
    },
  });

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-board-messages-"));
    logPath = join(dir, "calls.log");
    writeFileSync(logPath, "");
    const stubPath = join(dir, "orca-stub.sh");
    writeFileSync(
      stubPath,
      ["#!/bin/sh", `echo "$@" >> ${logPath}`, `printf '%s' '${canned}'`, ""].join("\n"),
    );
    chmodSync(stubPath, 0o755);
    server = await spawnServer(PORT, { ORCA_BOARD_FIXTURE: "", ORCA_CLI: stubPath });

    const failStubPath = join(dir, "orca-fail.sh");
    writeFileSync(
      failStubPath,
      [
        "#!/bin/sh",
        `printf '%s' '{"ok":false,"error":{"message":"SECRET_INBOX_TEXT"}}'`,
        "exit 1",
        "",
      ].join("\n"),
    );
    chmodSync(failStubPath, 0o755);
    failServer = await spawnServer(FAIL_PORT, {
      ORCA_BOARD_FIXTURE: "",
      ORCA_CLI: failStubPath,
    });
  });

  afterAll(() => {
    server.kill();
    failServer.kill();
  });

  test("HEAD makes no CLI calls while GET runs the inbox read", async () => {
    const head = await call(PORT, "/api/messages", undefined, "HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    expect(readFileSync(logPath, "utf8")).toBe("");

    const { status, body } = await call(PORT, "/api/messages");
    expect(status).toBe(200);
    expect(JSON.parse(body).messages[0].id).toBe("msg_stub");
    expect(readFileSync(logPath, "utf8")).toContain(
      `orchestration inbox --json --full --limit ${MESSAGES_LIMIT}`,
    );
  });

  test("a CLI failure is a plain 502 with no CLI text", async () => {
    const { status, body } = await call(FAIL_PORT, "/api/messages");
    expect(status).toBe(502);
    expect(JSON.parse(body).error).toBe("Could not load messages. Try again.");
    expect(body).not.toContain("SECRET_INBOX_TEXT");
  });
});
