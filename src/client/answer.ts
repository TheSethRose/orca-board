import type { AnswerResponse } from "../answer";
import { MAX_ANSWER_LENGTH, type PendingQuestion } from "../board";
import { el, icon } from "./dom";
import { CHECK_ICON, SEND_ICON } from "./icons";

export type SendAnswerResult = AnswerResponse;

/**
 * Submissions in flight, keyed by item uid. The card and the modal share this one
 * lock: a submit from either surface joins the same POST instead of sending a
 * second answer for the same item.
 */
const inFlight = new Map<string, Promise<SendAnswerResult>>();

async function postAnswer(
  fetchFn: typeof fetch,
  uid: string,
  answer: string,
  questionId: string | null,
): Promise<SendAnswerResult> {
  try {
    const response = await fetchFn(`/api/items/${encodeURIComponent(uid)}/answers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(questionId === null ? { answer } : { answer, questionId }),
      cache: "no-store",
    });
    const body = (await response.json().catch(() => null)) as AnswerResponse | null;
    if (body?.ok === true) return body;
    if (body && !body.ok && typeof body.error === "string" && body.error) return body;
    return {
      ok: false,
      error: `The board server answered ${response.status}. The answer was not sent.`,
    };
  } catch {
    return { ok: false, error: "The board server is not reachable. The answer was not sent." };
  }
}

/**
 * Posts one answer to the board server, joining any submission already in flight
 * for the same item. On failure the server's plain error comes back; the typed text
 * is the caller's to keep, and it is never cleared here.
 */
export function sendAnswer(
  fetchFn: typeof fetch,
  uid: string,
  answer: string,
  questionId: string | null = null,
): Promise<SendAnswerResult> {
  const pending = inFlight.get(uid);
  if (pending) return pending;
  const promise = postAnswer(fetchFn, uid, answer, questionId).finally(() => {
    if (inFlight.get(uid) === promise) inFlight.delete(uid);
  });
  inFlight.set(uid, promise);
  return promise;
}

/**
 * The answer controls for a Needs-you question: the prompt, one button per option, and
 * a short text box with Submit. Choosing an option sends that option's text; Submit
 * sends the typed text. Every click stops here, so using the controls never opens the
 * card's details. On `answered` the controls become a sent state and `onSent` runs
 * (the board refreshes). On `recorded_not_woken` the recorded answer stays put with a
 * retry-wake button. On any failure the typed answer stays under a plain error; an
 * uncertain failure also runs `onUncertain` so the board behind can refresh. While a
 * submission is in flight `onSendingChange` reports true (the modal uses it to block
 * dismissal, so feedback and the draft cannot be lost by closing).
 */
export function renderAnswerControls(options: {
  itemId: string;
  question: PendingQuestion;
  onSent: () => void;
  onUncertain?: () => void;
  onSendingChange?: (sending: boolean) => void;
}): HTMLElement {
  const { itemId, question, onSent, onUncertain, onSendingChange } = options;
  const root = el("div", { className: "answer-controls" });
  const errorEl = el("p", { className: "answer-error", role: "alert" });
  errorEl.hidden = true;
  const input = el("input", {
    type: "text",
    className: "answer-text",
    maxLength: MAX_ANSWER_LENGTH,
    autocomplete: "off",
  });
  input.setAttribute("aria-label", "Write an answer");
  const submitLabel = el("span", { className: "answer-submit-label" }, ["Submit"]);
  const submit = el("button", { type: "submit", className: "button-primary answer-submit" }, [
    icon(SEND_ICON, "answer-send-icon"),
    submitLabel,
  ]);
  const form = el("form", { className: "answer-form" }, [input, submit]);
  const optionButtons = question.options.map((label) => {
    const button = el("button", { type: "button", className: "answer-option" }, [label]);
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      void submitAnswer(label);
    });
    return button;
  });
  root.append(
    el("p", { className: "answer-question" }, [question.prompt]),
    ...(optionButtons.length ? [el("div", { className: "answer-options" }, optionButtons)] : []),
    form,
    errorEl,
  );
  // Clicks anywhere in the controls (the text box included) must not open the details.
  root.addEventListener("click", (event) => event.stopPropagation());

  let sending = false;
  let sent = false;
  let lastAnswer: string | null = null;

  function setDisabled(disabled: boolean) {
    input.disabled = disabled;
    submit.disabled = disabled;
    for (const button of optionButtons) button.disabled = disabled;
  }

  function showError(message: string | null) {
    errorEl.hidden = message === null;
    errorEl.textContent = message ?? "";
  }

  function showSent() {
    sent = true;
    root.replaceChildren(
      el("p", { className: "answer-sent", role: "status" }, [
        icon(CHECK_ICON, "answer-sent-icon"),
        "Answer sent",
      ]),
    );
    onSent();
  }

  function showNotWoken() {
    const retry = el(
      "button",
      { type: "button", className: "button-secondary answer-retry-wake" },
      ["Retry wake"],
    );
    const retryError = el("p", { className: "answer-error", role: "alert" });
    retryError.hidden = true;
    retry.addEventListener("click", async (event) => {
      event.stopPropagation();
      if (lastAnswer === null) return;
      retry.disabled = true;
      onSendingChange?.(true);
      const result = await sendAnswer(fetch, itemId, lastAnswer, question.id);
      onSendingChange?.(false);
      if (result.ok && result.state === "answered") {
        showSent();
        return;
      }
      retry.disabled = false;
      if (!result.ok) {
        retryError.hidden = false;
        retryError.textContent = result.error;
        if (result.code === "uncertain") onUncertain?.();
      }
    });
    root.replaceChildren(
      el("div", { className: "answer-not-woken" }, [
        el("p", { className: "answer-not-woken-text", role: "status" }, [
          "Answer recorded. The bot was not woken.",
        ]),
        retry,
        retryError,
      ]),
    );
  }

  async function submitAnswer(raw: string) {
    if (sending || sent) return;
    const answer = raw.trim();
    if (!answer) {
      showError("Write an answer first.");
      input.focus();
      return;
    }
    sending = true;
    lastAnswer = answer;
    setDisabled(true);
    submitLabel.textContent = "Sending…";
    showError(null);
    onSendingChange?.(true);
    const result = await sendAnswer(fetch, itemId, answer, question.id);
    sending = false;
    onSendingChange?.(false);
    if (!result.ok) {
      // Nothing is claimed recorded: keep the typed answer and say so plainly.
      setDisabled(false);
      submitLabel.textContent = "Submit";
      showError(result.error);
      if (result.code === "uncertain") onUncertain?.();
      return;
    }
    if (result.state === "recorded_not_woken") {
      showNotWoken();
      onSent();
      return;
    }
    showSent();
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitAnswer(input.value);
  });

  return root;
}
