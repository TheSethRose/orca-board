import type { AnswerResponse } from "../answer";
import { MAX_ANSWER_LENGTH, type PendingQuestion } from "../board";
import { el, icon } from "./dom";
import { CHECK_ICON, SEND_ICON } from "./icons";

export type SendAnswerResult =
  AnswerResponse | { ok: false; error: string; code: "busy" | "unreachable" };

/**
 * Submissions in flight, keyed by item uid. The card and the modal share this one
 * lock: a submit whose trimmed text matches the in-flight submission joins it, and
 * a submit with different text gets a busy outcome instead of the first request's
 * success, so its draft stays put for a retry once sending finishes.
 */
const inFlight = new Map<string, { answer: string; promise: Promise<SendAnswerResult> }>();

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
 * Posts one answer to the board server, joining a matching submission already in
 * flight for the same item. On failure the server's plain error comes back; the
 * typed text is the caller's to keep, and it is never cleared here.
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
    return pending.answer === trimmed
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
  inFlight.set(uid, { answer: trimmed, promise });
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
 * Per-item answer feedback, kept across board redraws keyed by uid: what the last
 * submission concluded, so the card and the modal can show it (including the wake
 * retry and an uncertain draft) even after a refresh redraws the card.
 */
export type AnswerFeedback =
  | { kind: "sent" }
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

function setAnswerFeedback(uid: string, feedback: AnswerFeedback | null) {
  if (feedback === null) feedbackByUid.delete(uid);
  else feedbackByUid.set(uid, feedback);
}

/**
 * The answer area for one item: live controls when a question is pending, or the
 * stored feedback when there is none to answer (sent, or recorded but not woken,
 * with its Retry wake control). Choosing an option sends that option's text;
 * Submit sends the typed text. Every click stops here, so using the controls never
 * opens the card's details. While a submission is in flight `onSendingChange`
 * reports true (the modal uses it to block dismissal). An uncertain outcome stores
 * its draft and error so they reappear here; a busy outcome (a different text
 * already sending for this item) only shows its message and keeps the draft.
 */
export function renderAnswerControls(options: {
  itemId: string;
  question: PendingQuestion | null;
  onSent: () => void;
  onUncertain?: () => void;
  onSendingChange?: (sending: boolean) => void;
}): HTMLElement {
  const { itemId, question, onSent, onUncertain, onSendingChange } = options;
  const root = el("div", { className: "answer-controls" });
  // Clicks anywhere in the answer area (the text box included) never open details.
  root.addEventListener("click", (event) => event.stopPropagation());

  const feedback = answerFeedback(itemId);
  if (feedback?.kind === "recorded_not_woken") {
    renderNotWoken(feedback);
    return root;
  }
  if (feedback?.kind === "sent" && question === null) {
    renderSent();
    return root;
  }
  if (question === null) return root;
  // A pending question supersedes a stale sent note.
  if (feedback?.kind === "sent") setAnswerFeedback(itemId, null);
  renderControls(feedback?.kind === "uncertain" ? feedback : null);
  return root;

  function renderSent() {
    root.replaceChildren(
      el("p", { className: "answer-sent", role: "status" }, [
        icon(CHECK_ICON, "answer-sent-icon"),
        "Answer sent",
      ]),
    );
  }

  function showSent() {
    setAnswerFeedback(itemId, { kind: "sent" });
    renderSent();
    onSent();
  }

  function renderNotWoken(current: Extract<AnswerFeedback, { kind: "recorded_not_woken" }>) {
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
        showSent();
        return;
      }
      if (result.ok) {
        // Still not woken: the server consumed the old receipt and issued a new one.
        const next: AnswerFeedback = {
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
      const retryable = result.code === "unreachable";
      const next: AnswerFeedback = {
        kind: "recorded_not_woken",
        answer: current.answer,
        questionId: current.questionId,
        receipt: current.receipt,
        // A consumed or expired receipt cannot be retried; a dead server can.
        error: result.error,
        retryable,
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

  function renderControls(uncertain: Extract<AnswerFeedback, { kind: "uncertain" }> | null) {
    const errorEl = el("p", { className: "answer-error", role: "alert" });
    errorEl.hidden = true;
    const input = el("input", {
      type: "text",
      className: "answer-text",
      maxLength: MAX_ANSWER_LENGTH,
      autocomplete: "off",
    });
    input.setAttribute("aria-label", "Write an answer");
    const draft = uncertain;
    // An uncertain draft reappears only for the question it was typed against.
    if (
      draft &&
      (draft.questionId === null || question?.id === null || draft.questionId === question?.id)
    ) {
      input.value = draft.answer;
      errorEl.hidden = false;
      errorEl.textContent = draft.error;
    }
    const submitLabel = el("span", { className: "answer-submit-label" }, ["Submit"]);
    const submit = el("button", { type: "submit", className: "button-primary answer-submit" }, [
      icon(SEND_ICON, "answer-send-icon"),
      submitLabel,
    ]);
    const form = el("form", { className: "answer-form" }, [input, submit]);
    const optionButtons = (question?.options ?? []).map((label) => {
      const button = el("button", { type: "button", className: "answer-option" }, [label]);
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        void submitAnswer(label);
      });
      return button;
    });
    root.append(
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
        showSent();
        return;
      }
      if (result.ok) {
        setAnswerFeedback(itemId, {
          kind: "recorded_not_woken",
          answer,
          questionId: question?.id ?? null,
          receipt: result.receipt,
          error: null,
          retryable: true,
        });
        const current = answerFeedback(itemId) as Extract<
          AnswerFeedback,
          { kind: "recorded_not_woken" }
        >;
        renderNotWoken(current);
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
