import { describe, expect, test } from "bun:test";
import fixtureDetail from "../fixtures/item-detail.json";
import fixtureItems from "../fixtures/items.json";
import {
  boardAnswerableQuestion,
  isBoardAnswerable,
  normalizeItem,
  parsePage,
  parsePendingQuestions,
} from "../src/board";
import { answerViewFor, setAnswerFeedback } from "../src/client/answer";
import { parseItemDetail } from "../src/detail";

const twoQuestions = {
  eventId: "e701",
  text: "Launch copy choices",
  gist: "Launch copy choices",
  decisions: [
    {
      question: "Which tone should the launch copy use?",
      replies: [
        { label: "Option A", detail: "Short and direct", recommended: true },
        { label: "Option B", detail: "Warm and friendly", recommended: false },
      ],
    },
    {
      question: "Where should it run first?",
      replies: [
        { label: "Option A", detail: "Homepage hero", recommended: false },
        { label: "Option B", detail: "Email header", recommended: true },
      ],
    },
  ],
};

const multiQuestion = {
  eventId: "e702",
  gist: "Announcement channels",
  decisions: [
    {
      question: "Which channels should the announcement run on?",
      multi: true,
      replies: [
        { label: "Email", detail: "Weekly digest", recommended: true },
        { label: "Homepage banner", recommended: false },
      ],
    },
  ],
};

const singleQuestion = {
  eventId: "e5",
  gist: "Headline choice",
  decisions: [
    {
      question: "Which headline?",
      replies: [
        { label: "Option A", recommended: true },
        { label: "Option B", recommended: false },
      ],
    },
  ],
};

describe("separate pending questions", () => {
  test("two decisions with identical labels parse as two separate questions", () => {
    const questions = parsePendingQuestions(twoQuestions);
    expect(questions).toHaveLength(2);
    expect(questions[0]).toEqual({
      id: "e701",
      prompt: "Which tone should the launch copy use?",
      context: "Launch copy choices",
      options: [
        { label: "Option A", detail: "Short and direct", recommended: true },
        { label: "Option B", detail: "Warm and friendly", recommended: false },
      ],
      multiple: false,
    });
    expect(questions[1]).toEqual({
      id: "e701",
      prompt: "Where should it run first?",
      context: "Launch copy choices",
      options: [
        { label: "Option A", detail: "Homepage hero", recommended: false },
        { label: "Option B", detail: "Email header", recommended: true },
      ],
      multiple: false,
    });
    // Identical labels never merge or dedupe across questions.
    expect(questions[0]?.options.map((option) => option.label)).toEqual(["Option A", "Option B"]);
    expect(questions[1]?.options.map((option) => option.label)).toEqual(["Option A", "Option B"]);
  });

  test("a pick-several decision carries its multiple marking and option details", () => {
    expect(parsePendingQuestions(multiQuestion)).toEqual([
      {
        id: "e702",
        prompt: "Which channels should the announcement run on?",
        context: "Announcement channels",
        options: [
          { label: "Email", detail: "Weekly digest", recommended: true },
          { label: "Homepage banner", detail: null, recommended: false },
        ],
        multiple: true,
      },
    ]);
  });

  test("context falls back to gist, then context, then null", () => {
    const base = { decisions: [{ question: "Pick?", replies: [{ label: "A" }] }] };
    expect(parsePendingQuestions({ ...base, gist: "Gist words" })[0]?.context).toBe("Gist words");
    expect(parsePendingQuestions({ ...base, context: "Context words" })[0]?.context).toBe(
      "Context words",
    );
    expect(parsePendingQuestions(base)[0]?.context).toBeNull();
  });
});

describe("board answerable classification", () => {
  test("one single-selection question with replies is answerable", () => {
    const questions = parsePendingQuestions(singleQuestion);
    expect(isBoardAnswerable(questions)).toBe(true);
    expect(boardAnswerableQuestion(questions)?.prompt).toBe("Which headline?");
  });

  test("one single-selection question with no replies is answerable (free text)", () => {
    const questions = parsePendingQuestions({
      eventId: "e9",
      decisions: [{ question: "Why that date?" }],
    });
    expect(isBoardAnswerable(questions)).toBe(true);
    expect(boardAnswerableQuestion(questions)?.options).toEqual([]);
  });

  test("two questions are complex even when they share the ask id", () => {
    const questions = parsePendingQuestions(twoQuestions);
    expect(isBoardAnswerable(questions)).toBe(false);
    expect(boardAnswerableQuestion(questions)).toBeNull();
  });

  test("a multiple-selection question is complex", () => {
    const questions = parsePendingQuestions(multiQuestion);
    expect(isBoardAnswerable(questions)).toBe(false);
    expect(boardAnswerableQuestion(questions)).toBeNull();
  });

  test("a question with no id to bind to is complex", () => {
    const questions = parsePendingQuestions({
      decisions: [{ question: "Which colour?", replies: [{ label: "Red" }] }],
    });
    expect(isBoardAnswerable(questions)).toBe(false);
  });

  test("no questions is not answerable", () => {
    expect(isBoardAnswerable([])).toBe(false);
    expect(boardAnswerableQuestion([])).toBeNull();
  });

  test("a malformed second decision poisons a two-decision ask", () => {
    const questions = parsePendingQuestions({
      eventId: "e703",
      gist: "Rollout choices",
      decisions: [
        {
          question: "When should the rollout start?",
          replies: [{ label: "Option A" }, { label: "Option B" }],
        },
        { replies: [{ label: "Option A" }] },
      ],
    });
    // Retained, never dropped: both decisions stay, the bad one marked malformed.
    expect(questions).toHaveLength(2);
    expect(questions[1]?.malformed).toBe(true);
    expect(questions[1]?.prompt).toBe("");
    expect(isBoardAnswerable(questions)).toBe(false);
    expect(boardAnswerableQuestion(questions)).toBeNull();
  });

  test("a single malformed decision is complex, by prompt or by replies shape", () => {
    const noPrompt = parsePendingQuestions({
      eventId: "e1",
      decisions: [{ replies: [{ label: "Red" }] }],
    });
    expect(noPrompt).toHaveLength(1);
    expect(noPrompt[0]?.malformed).toBe(true);
    expect(isBoardAnswerable(noPrompt)).toBe(false);

    const badReplies = parsePendingQuestions({
      eventId: "e1",
      decisions: [{ question: "Which colour?", replies: "Red or blue" }],
    });
    expect(badReplies[0]?.malformed).toBe(true);
    expect(isBoardAnswerable(badReplies)).toBe(false);

    const notAnObject = parsePendingQuestions({ eventId: "e1", decisions: ["junk"] });
    expect(notAnObject[0]?.malformed).toBe(true);
    expect(isBoardAnswerable(notAnObject)).toBe(false);
  });
});

describe("text-only pending questions", () => {
  const textOnly = {
    eventId: "e705",
    text: "Which date should the release ship?",
    gist: "Release date",
  };

  test("the text-only shape parses to one free-text question", () => {
    expect(parsePendingQuestions(textOnly)).toEqual([
      {
        id: "e705",
        prompt: "Which date should the release ship?",
        context: "Release date",
        options: [],
        multiple: false,
      },
    ]);
    // An empty decisions list from the question view reads the same way.
    expect(parsePendingQuestions({ ...textOnly, decisions: [] })).toEqual(
      parsePendingQuestions(textOnly),
    );
  });

  test("it classifies exactly like the structured no-replies shape", () => {
    const structured = parsePendingQuestions({
      eventId: "e705",
      gist: "Release date",
      decisions: [{ question: "Which date should the release ship?" }],
    });
    expect(isBoardAnswerable(parsePendingQuestions(textOnly))).toBe(true);
    expect(isBoardAnswerable(structured)).toBe(true);
    expect(boardAnswerableQuestion(parsePendingQuestions(textOnly))?.prompt).toBe(
      "Which date should the release ship?",
    );
    expect(answerViewFor("itm_q_textonly", parsePendingQuestions(textOnly)).kind).toBe("controls");
  });

  test("text-only with no id to bind to routes complex, like its structured twin", () => {
    expect(isBoardAnswerable(parsePendingQuestions({ text: "Which date?" }))).toBe(false);
  });

  test("no decisions and no text still reads as no questions", () => {
    expect(parsePendingQuestions({ eventId: "e1", gist: "Nothing here" })).toEqual([]);
    expect(parsePendingQuestions({})).toEqual([]);
  });

  test("a present non-array decisions field is malformed, for object and string alike", () => {
    for (const decisions of [{ question: "Who?" }, "owner is named in the text", 42]) {
      const questions = parsePendingQuestions({
        eventId: "e706",
        text: "Who should own the support rota this week?",
        gist: "Support rota owner",
        decisions,
      });
      expect(questions).toHaveLength(1);
      expect(questions[0]?.malformed).toBe(true);
      expect(questions[0]?.prompt).toBe("Who should own the support rota this week?");
      expect(isBoardAnswerable(questions)).toBe(false);
      expect(answerViewFor("itm_q_baddec", questions).kind).toBe("complex");
    }
    // The genuine text-only shape (decisions absent) is unaffected.
    expect(isBoardAnswerable(parsePendingQuestions(textOnly))).toBe(true);
  });
});

describe("per-question payloads", () => {
  test("normalizeItem carries each question separately from list replies", () => {
    const item = normalizeItem({
      uid: "itm_501",
      number: 501,
      title: "Pick the launch copy settings",
      status: "needs_you",
      owner: { name: "nova" },
      links: [],
      question: twoQuestions,
    });
    expect(item?.questions).toHaveLength(2);
    expect(item?.questions[0]?.prompt).toContain("tone");
    expect(item?.questions[1]?.prompt).toContain("run first");
  });

  test("parseItemDetail carries each question separately from detail replies", () => {
    const detail = parseItemDetail(JSON.stringify(fixtureDetail.itm_501));
    expect(detail.questions).toHaveLength(2);
    expect(detail.questions[0]?.options[0]).toEqual({
      label: "Option A",
      detail: "Short and direct",
      recommended: true,
    });
    expect(detail.questions[1]?.options[0]).toEqual({
      label: "Option A",
      detail: "Homepage hero",
      recommended: false,
    });
    const multi = parseItemDetail(JSON.stringify(fixtureDetail.itm_502));
    expect(multi.questions).toHaveLength(1);
    expect(multi.questions[0]?.multiple).toBe(true);
  });

  test("the shipped fixtures carry the two fixture proofs", () => {
    const all = fixtureItems.flatMap((page) => parsePage(JSON.stringify(page)).items);
    const two = all.find((item) => item.id === "itm_501");
    expect(two?.questions).toHaveLength(2);
    expect(two?.questions[0]?.options.map((option) => option.label)).toEqual([
      "Option A",
      "Option B",
    ]);
    expect(two?.questions[1]?.options.map((option) => option.label)).toEqual([
      "Option A",
      "Option B",
    ]);
    expect(isBoardAnswerable(two?.questions ?? [])).toBe(false);
    const multi = all.find((item) => item.id === "itm_502");
    expect(multi?.questions[0]?.multiple).toBe(true);
    expect(isBoardAnswerable(multi?.questions ?? [])).toBe(false);
    const malformedTwo = all.find((item) => item.id === "itm_503");
    expect(malformedTwo?.questions).toHaveLength(2);
    expect(malformedTwo?.questions[1]?.malformed).toBe(true);
    expect(isBoardAnswerable(malformedTwo?.questions ?? [])).toBe(false);
    const malformedSingle = all.find((item) => item.id === "itm_504");
    expect(malformedSingle?.questions[0]?.malformed).toBe(true);
    expect(isBoardAnswerable(malformedSingle?.questions ?? [])).toBe(false);
    const textOnly = all.find((item) => item.id === "itm_505");
    expect(textOnly?.questions).toEqual([
      {
        id: "e705",
        prompt: "Which date should the release ship?",
        context: "Release date",
        options: [],
        multiple: false,
      },
    ]);
    expect(isBoardAnswerable(textOnly?.questions ?? [])).toBe(true);
  });

  test("detail payloads carry malformed and text-only questions too", () => {
    const malformed = parseItemDetail(JSON.stringify(fixtureDetail.itm_503));
    expect(malformed.questions).toHaveLength(2);
    expect(malformed.questions[1]?.malformed).toBe(true);
    expect(isBoardAnswerable(malformed.questions)).toBe(false);
    const textOnly = parseItemDetail(JSON.stringify(fixtureDetail.itm_505));
    expect(textOnly.questions).toHaveLength(1);
    expect(textOnly.questions[0]?.prompt).toBe("Which date should the release ship?");
    expect(isBoardAnswerable(textOnly.questions)).toBe(true);
    const badDecisions = parseItemDetail(JSON.stringify(fixtureDetail.itm_506));
    expect(badDecisions.questions).toHaveLength(1);
    expect(badDecisions.questions[0]?.malformed).toBe(true);
    expect(isBoardAnswerable(badDecisions.questions)).toBe(false);
    const listed = fixtureItems
      .flatMap((page) => parsePage(JSON.stringify(page)).items)
      .find((item) => item.id === "itm_506");
    expect(listed?.questions[0]?.malformed).toBe(true);
    expect(isBoardAnswerable(listed?.questions ?? [])).toBe(false);
  });
});

describe("answer view routing", () => {
  test("complex question sets render read-only, never controls", () => {
    expect(answerViewFor("itm_q_two", parsePendingQuestions(twoQuestions)).kind).toBe("complex");
    expect(answerViewFor("itm_q_multi", parsePendingQuestions(multiQuestion)).kind).toBe("complex");
    expect(
      answerViewFor(
        "itm_q_noid",
        parsePendingQuestions({
          decisions: [{ question: "Which colour?", replies: [{ label: "Red" }] }],
        }),
      ).kind,
    ).toBe("complex");
  });

  test("an answerable question still renders controls", () => {
    expect(answerViewFor("itm_q_single", parsePendingQuestions(singleQuestion)).kind).toBe(
      "controls",
    );
    expect(answerViewFor("itm_q_none", []).kind).toBe("none");
  });

  test("stored sent feedback does not hide a later complex ask", () => {
    setAnswerFeedback("itm_q_sent", { kind: "sent", questionId: "e1" });
    // A later ID-less complex ask: the sent state must not hide its routing.
    const idlessComplex = parsePendingQuestions({
      decisions: [{ question: "Which colour?", replies: [{ label: "Red" }] }],
    });
    expect(answerViewFor("itm_q_sent", idlessComplex).kind).toBe("complex");
    // Neither does a later multi-question ask under a new id.
    const laterTwo = parsePendingQuestions({ ...twoQuestions, eventId: "e999" });
    expect(answerViewFor("itm_q_sent", laterTwo).kind).toBe("complex");
  });

  test("sent feedback still shows for the same still-answerable question", () => {
    setAnswerFeedback("itm_q_sent_same", { kind: "sent", questionId: "e5" });
    expect(answerViewFor("itm_q_sent_same", parsePendingQuestions(singleQuestion)).kind).toBe(
      "sent",
    );
  });

  test("malformed asks render complex, never controls", () => {
    const malformed = parsePendingQuestions({
      eventId: "e703",
      decisions: [
        { question: "When?", replies: [{ label: "Option A" }] },
        { replies: [{ label: "Option A" }] },
      ],
    });
    expect(answerViewFor("itm_q_bad", malformed).kind).toBe("complex");
  });
});
