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

  test("stored sent feedback still wins over a complex stale read", () => {
    setAnswerFeedback("itm_q_sent", { kind: "sent", questionId: "e701" });
    expect(answerViewFor("itm_q_sent", parsePendingQuestions(twoQuestions)).kind).toBe("sent");
  });
});
