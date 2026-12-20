import { MAX_ANSWER_LENGTH, type PendingQuestion } from "../board";
import { el, icon } from "./dom";
import { CHECK_ICON, SEND_ICON } from "./icons";

export type SendAnswerResult = { ok: true } | { ok: false; error: string };

/**
 * Posts one answer to the board server. On failure the server's plain error comes back;
 * the typed text is the caller's to keep, and it is never cleared here.
 */
export async function sendAnswer(
  fetchFn: typeof fetch,
  uid: string,
  answer: string,
): Promise<SendAnswerResult> {
  try {
    const response = await fetchFn(`/api/items/${encodeURIComponent(uid)}/answers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer }),
      cache: "no-store",
    });
    const body = (await response.json().catch(() => null)) as {
      ok?: unknown;
      error?: unknown;
    } | null;
    if (body?.ok === true) return { ok: true };
    return {
      ok: false,
      error:
        typeof body?.error === "string" && body.error
          ? body.error
          : `The board server answered ${response.status}. The answer was not sent.`,
    };
  } catch {
    return { ok: false, error: "The board server is not reachable. The answer was not sent." };
  }
}

/**
 * The answer controls for a Needs-you question: the prompt, one button per option, and
 * a short text box with Submit. Choosing an option sends that option's text; Submit
 * sends the typed text. Every click stops here, so using the controls never opens the
 * card's details. On success the controls become a sent state and `onSent` runs (the
 * board refreshes); on failure the typed answer stays put under a plain error.
 */
export function renderAnswerControls(options: {
  itemId: string;
  question: PendingQuestion;
  onSent: () => void;
}): HTMLElement {
  const { itemId, question, onSent } = options;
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
    if (sending || sent) return;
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
    const result = await sendAnswer(fetch, itemId, answer);
    sending = false;
    if (!result.ok) {
      // Nothing was recorded: keep the typed answer and say so plainly.
      setDisabled(false);
      submitLabel.textContent = "Submit";
      showError(result.error);
      return;
    }
    sent = true;
    root.replaceChildren(
      el("p", { className: "answer-sent", role: "status" }, [
        icon(CHECK_ICON, "answer-sent-icon"),
        "Answer sent",
      ]),
    );
    onSent();
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitAnswer(input.value);
  });

  return root;
}
