import type { AnswerResponse } from "../answer";
import {
  boardAnswerableQuestion,
  MAX_ANSWER_LENGTH,
  type PendingQuestion,
  type QuestionOption,
} from "../board";
import { el, icon } from "./dom";
import { CHECK_ICON, SEND_ICON } from "./icons";

export type SendAnswerResult =
  AnswerResponse | { ok: false; error: string; code: "busy" | "unreachable" };

/**
 * The submission in flight per item, keyed by uid with its join fields recorded
 * separately (question ID, then trimmed answer text — never a concatenated
 * string, so crafted values cannot collide across the boundary). A submit joins
 * only when both fields match; otherwise it gets a busy outcome instead of the
 * in-flight request's result, so its draft stays put for a retry.
 */
const inFlight = new Map<
  string,
  { questionId: string | null; answer: string; promise: Promise<SendAnswerResult> }
>();

async function postJson(
  fetchFn: typeof fetch,
  path: string,
  body: unknown,
  unreachableError: string,
): Promise<SendAnswerResult> {
  try {
    const response = await fetchFn(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    const parsed = (await response.json().catch(() => null)) as AnswerResponse | null;
    if (parsed?.ok === true) return parsed;
    if (parsed && !parsed.ok && typeof parsed.error === "string" && parsed.error) return parsed;
    return {
      ok: false,
      error: `The board server answered ${response.status}. The answer was not sent.`,
    };
  } catch {
    return { ok: false, error: unreachableError, code: "unreachable" };
  }
}

/**
 * Posts one answer to the board server, joining a matching submission (same item,
 * same question, same trimmed text) already in flight. On failure the server's
 * plain error comes back; the typed text is the caller's to keep.
 */
export function sendAnswer(
  fetchFn: typeof fetch,
  uid: string,
  answer: string,
  questionId: string | null = null,
): Promise<SendAnswerResult> {
  const trimmed = answer.trim();
  const pending = inFlight.get(uid);
  if (pending) {
    return pending.questionId === questionId && pending.answer === trimmed
      ? pending.promise
      : Promise.resolve({
          ok: false,
          error: "Wait for the answer to finish sending.",
          code: "busy" as const,
        });
  }
  const promise = postJson(
    fetchFn,
    `/api/items/${encodeURIComponent(uid)}/answers`,
    questionId === null ? { answer: trimmed } : { answer: trimmed, questionId },
    "The board server is not reachable. The answer was not sent.",
  ).finally(() => {
    if (inFlight.get(uid)?.promise === promise) inFlight.delete(uid);
  });
  inFlight.set(uid, { questionId, answer: trimmed, promise });
  return promise;
}

/**
 * Re-delivers only the wake for a recorded answer, presenting the one-use receipt
 * the answers route issued for it. Sends no answer text of its own.
 */
export function wakeAnswer(
  fetchFn: typeof fetch,
  uid: string,
  receipt: string,
): Promise<SendAnswerResult> {
  return postJson(
    fetchFn,
    `/api/items/${encodeURIComponent(uid)}/answers/wake`,
    { receipt },
    "The board server is not reachable. The wake was not sent.",
  );
}

/**
 * Per-item answer feedback, kept across board redraws keyed by uid and bound to
 * the question that produced it: what the last submission concluded, so the card
 * and the modal can show it (including the wake retry and an uncertain draft)
 * even after a refresh redraws the card or a stale read shows the old question.
 */
export type AnswerFeedback =
  | { kind: "sent"; questionId: string | null }
  | {
      kind: "recorded_not_woken";
      answer: string;
      questionId: string | null;
      receipt: string;
      error: string | null;
      retryable: boolean;
    }
  | { kind: "uncertain"; answer: string; questionId: string | null; error: string };

const feedbackByUid = new Map<string, AnswerFeedback>();

export function answerFeedback(uid: string): AnswerFeedback | null {
  return feedbackByUid.get(uid) ?? null;
}

export function setAnswerFeedback(uid: string, feedback: AnswerFeedback | null) {
  if (feedback === null) feedbackByUid.delete(uid);
  else feedbackByUid.set(uid, feedback);
}

/** Sent feedback bound to the question that produced it. */
export function sentFeedbackFor(questionId: string | null): AnswerFeedback {
  return { kind: "sent", questionId };
}

type NotWokenFeedback = Extract<AnswerFeedback, { kind: "recorded_not_woken" }>;
type UncertainFeedback = Extract<AnswerFeedback, { kind: "uncertain" }>;

/** What an answer area should show for an item given its stored feedback and questions. */
export type AnswerView =
  | { kind: "sent" }
  | { kind: "recorded_not_woken"; feedback: NotWokenFeedback }
  | { kind: "uncertain"; feedback: UncertainFeedback }
  | { kind: "controls"; draft: string | null; error: string | null }
  | { kind: "complex" }
  | { kind: "none" };

/**
 * Decides the answer area for an item. Stored feedback for the latest submission
 * wins over the controls, including over a stale pending question for the same
 * question id; a genuinely new question (different id) supersedes old feedback
 * and shows its controls. Uncertain feedback renders with or without a pending
 * question, as a draft in the controls when the question is still pending. With
 * no feedback to show, a board-answerable item (exactly one single-selection
 * question, bindable by id) shows its controls; pending questions that are not
 * answerable show read-only as complex, with no submit path. A pending complex
 * ask also wins over stored sent feedback, so an old sent state can never hide a
 * later complex ask behind it; sent feedback keeps working for the same
 * still-answerable question it was sent on.
 */
export function answerViewFor(uid: string, questions: readonly PendingQuestion[]): AnswerView {
  const question = questions[0] ?? null;
  const controlsOrComplex = (draft: string | null, error: string | null): AnswerView =>
    boardAnswerableQuestion(questions) !== null
      ? { kind: "controls", draft, error }
      : { kind: "complex" };
  const feedback = answerFeedback(uid);
  if (!feedback) {
    return question ? controlsOrComplex(null, null) : { kind: "none" };
  }
  const superseded =
    question !== null &&
    feedback.questionId !== null &&
    question.id !== null &&
    feedback.questionId !== question.id;
  if (superseded) return controlsOrComplex(null, null);
  if (feedback.kind === "sent") {
    // A later complex ask routes to Orca even when it carries no id the sent
    // state could be superseded by; the sent note must not hide it.
    if (question !== null && boardAnswerableQuestion(questions) === null) {
      return { kind: "complex" };
    }
    return { kind: "sent" };
  }
  if (feedback.kind === "recorded_not_woken") {
    return { kind: "recorded_not_woken", feedback };
  }
  if (question === null) return { kind: "uncertain", feedback };
  const sameQuestion =
    feedback.questionId === null || question.id === null || feedback.questionId === question.id;
  return controlsOrComplex(
    sameQuestion ? feedback.answer : null,
    sameQuestion ? feedback.error : null,
  );
}

/**
 * The answer area for one item: live controls when exactly one answerable question
 * is pending, every question read-only with an "Answer in Orca" line when the item
 * is complex, or the stored feedback when there is none to answer (sent, recorded
 * but not woken with its Retry wake control, or uncertain with its draft and
 * error). Choosing an option sends that option's text; Submit sends the typed
 * text. Every click stops here, so using the controls never opens the card's
 * details. While a submission is in flight `onSendingChange` reports true (the
 * modal uses it to block dismissal). A busy outcome (a different submission
 * already sending for this item) only shows its message and keeps the draft.
 * Answerable controls show the ask's context text and each option's detail as
 * compact meta text on the card and in the details alike.
 */
export function renderAnswerControls(options: {
  itemId: string;
  questions: readonly PendingQuestion[];
  onSent: () => void;
  onUncertain?: () => void;
  onSendingChange?: (sending: boolean) => void;
}): HTMLElement {
  const { itemId, questions, onSent, onUncertain, onSendingChange } = options;
  const question = boardAnswerableQuestion(questions);
  const root = el("div", { className: "answer-controls" });
  // Clicks anywhere in the answer area (the text box included) never open details.
  root.addEventListener("click", (event) => event.stopPropagation());

  const view = answerViewFor(itemId, questions);
  if (view.kind === "controls" && answerFeedback(itemId) !== null) {
    // A new question superseded the stored feedback; drop it so it cannot return.
    const stored = answerFeedback(itemId) as AnswerFeedback;
    const first = questions[0];
    if (stored.questionId !== null && first?.id && stored.questionId !== first.id) {
      setAnswerFeedback(itemId, null);
    }
  }
  if (view.kind === "complex" && answerFeedback(itemId)?.kind === "sent") {
    // The sent note belongs to an earlier question; the complex ask routes to
    // Orca now, so drop the stale note instead of letting it hide the ask later.
    setAnswerFeedback(itemId, null);
  }
  if (view.kind === "sent") renderSent();
  else if (view.kind === "recorded_not_woken") renderNotWoken(view.feedback);
  else if (view.kind === "uncertain") renderUncertain(view.feedback);
  else if (view.kind === "controls") renderControls(view.draft, view.error);
  else if (view.kind === "complex") renderComplex();
  return root;

  /** A recommended marker for an option the data marks recommended. */
  function recommendedTag(): HTMLElement {
    return el("span", { className: "question-recommended" }, ["Recommended"]);
  }

  /** One read-only question block: its prompt, any pick-several marking, and its own options. */
  function questionBlock(pending: PendingQuestion): HTMLElement {
    const head = [
      el("span", {}, [pending.prompt.trim() ? pending.prompt : "Question unavailable"]),
    ];
    if (pending.multiple) {
      head.push(el("span", { className: "tag question-multiple" }, ["Pick several"]));
    }
    const rows = pending.options.map((option) => {
      const row = el("div", { className: "question-option" }, [
        el("span", { className: "question-option-label" }, [option.label]),
      ]);
      if (option.recommended) row.append(recommendedTag());
      if (option.detail) {
        row.append(el("span", { className: "question-option-detail" }, [option.detail]));
      }
      return row;
    });
    return el("div", { className: "question-block" }, [
      el("p", { className: "answer-question" }, head),
      ...(rows.length ? [el("div", { className: "question-options" }, rows)] : []),
    ]);
  }

  /** Complex items: every question in full, read-only, with no submit path. */
  function renderComplex() {
    const context = questions[0]?.context;
    root.replaceChildren(
      ...(context ? [el("p", { className: "answer-context" }, [context])] : []),
      ...questions.map((pending) => questionBlock(pending)),
      el("p", { className: "answer-in-orca", role: "status" }, ["Answer in Orca"]),
    );
  }

  function renderSent() {
    root.replaceChildren(
      el("p", { className: "answer-sent", role: "status" }, [
        icon(CHECK_ICON, "answer-sent-icon", "sm"),
        "Answer sent",
      ]),
    );
  }

  function showSent(questionId: string | null) {
    setAnswerFeedback(itemId, sentFeedbackFor(questionId));
    renderSent();
    onSent();
  }

  function renderUncertain(feedback: UncertainFeedback) {
    root.replaceChildren(
      el("div", { className: "answer-uncertain" }, [
        el("p", { className: "answer-error", role: "alert" }, [feedback.error]),
        el("p", { className: "answer-uncertain-draft" }, [`Answer draft: ${feedback.answer}`]),
      ]),
    );
  }

  function renderNotWoken(current: NotWokenFeedback) {
    const retry = el(
      "button",
      { type: "button", className: "button-secondary answer-retry-wake" },
      ["Retry wake"],
    );
    retry.disabled = !current.retryable;
    const errorEl = el("p", { className: "answer-error", role: "alert" });
    errorEl.hidden = current.error === null;
    errorEl.textContent = current.error ?? "";
    retry.addEventListener("click", async (event) => {
      event.stopPropagation();
      retry.disabled = true;
      onSendingChange?.(true);
      const result = await wakeAnswer(fetch, itemId, current.receipt);
      onSendingChange?.(false);
      if (result.ok && result.state === "answered") {
        // Key the sent note to the question the recorded answer belongs to, from
        // the stored feedback — the current render usually has no question left.
        showSent(current.questionId);
        return;
      }
      if (result.ok) {
        // Still not woken: the server consumed the old receipt and issued a new one.
        const next: NotWokenFeedback = {
          kind: "recorded_not_woken",
          answer: current.answer,
          questionId: current.questionId,
          receipt: result.receipt,
          error: null,
          retryable: true,
        };
        setAnswerFeedback(itemId, next);
        renderNotWoken(next);
        onSent();
        return;
      }
      const next: NotWokenFeedback = {
        kind: "recorded_not_woken",
        answer: current.answer,
        questionId: current.questionId,
        receipt: current.receipt,
        // A consumed or expired receipt cannot be retried; a dead server can.
        error: result.error,
        retryable: result.code === "unreachable",
      };
      setAnswerFeedback(itemId, next);
      renderNotWoken(next);
      if (result.code === "uncertain") onUncertain?.();
    });
    root.replaceChildren(
      el("div", { className: "answer-not-woken" }, [
        el("p", { className: "answer-not-woken-text", role: "status" }, [
          "Answer recorded. The bot was not woken.",
        ]),
        retry,
        errorEl,
      ]),
    );
  }

  function renderControls(draft: string | null, draftError: string | null) {
    const errorEl = el("p", { className: "answer-error", role: "alert" });
    errorEl.hidden = true;
    const input = el("input", {
      type: "text",
      className: "answer-text",
      maxLength: MAX_ANSWER_LENGTH,
      autocomplete: "off",
    });
    input.setAttribute("aria-label", "Write an answer");
    if (draft !== null) {
      input.value = draft;
      errorEl.hidden = false;
      errorEl.textContent = draftError ?? "";
    }
    const submitLabel = el("span", { className: "answer-submit-label" }, ["Submit"]);
    const submit = el("button", { type: "submit", className: "button-primary answer-submit" }, [
      icon(SEND_ICON, "answer-send-icon", "sm"),
      submitLabel,
    ]);
    const form = el("form", { className: "answer-form" }, [input, submit]);
    const optionButtons = (question?.options ?? []).map((option: QuestionOption) => {
      const children: (Node | string)[] = [option.label];
      if (option.recommended) children.push(" ", recommendedTag());
      if (option.detail) {
        children.push(el("span", { className: "question-option-detail" }, [option.detail]));
      }
      const button = el("button", { type: "button", className: "answer-option" }, children);
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        void submitAnswer(option.label);
      });
      return button;
    });
    root.append(
      ...(question?.context ? [el("p", { className: "answer-context" }, [question.context])] : []),
      el("p", { className: "answer-question" }, [question?.prompt ?? ""]),
      ...(optionButtons.length ? [el("div", { className: "answer-options" }, optionButtons)] : []),
      form,
      errorEl,
    );

    let sending = false;

    function setDisabled(disabled: boolean) {
      input.disabled = disabled;
      submit.disabled = disabled;
      for (const button of optionButtons) button.disabled = disabled;
    }

    function showError(message: string | null) {
      errorEl.hidden = message === null;
      errorEl.textContent = message ?? "";
    }

    async function submitAnswer(raw: string) {
      if (sending) return;
      const answer = raw.trim();
      if (!answer) {
        showError("Write an answer first.");
        input.focus();
        return;
      }
      sending = true;
      setDisabled(true);
      submitLabel.textContent = "Sending…";
      showError(null);
      onSendingChange?.(true);
      const result = await sendAnswer(fetch, itemId, answer, question?.id ?? null);
      sending = false;
      onSendingChange?.(false);
      if (result.ok && result.state === "answered") {
        showSent(question?.id ?? null);
        return;
      }
      if (result.ok) {
        const next: NotWokenFeedback = {
          kind: "recorded_not_woken",
          answer,
          questionId: question?.id ?? null,
          receipt: result.receipt,
          error: null,
          retryable: true,
        };
        setAnswerFeedback(itemId, next);
        renderNotWoken(next);
        onSent();
        return;
      }
      // Nothing is claimed recorded: keep the typed answer and say so plainly.
      setDisabled(false);
      submitLabel.textContent = "Submit";
      showError(result.error);
      if (result.code === "uncertain") {
        setAnswerFeedback(itemId, {
          kind: "uncertain",
          answer,
          questionId: question?.id ?? null,
          error: result.error,
        });
        onUncertain?.();
      }
    }

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitAnswer(input.value);
    });
  }
}
