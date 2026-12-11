import type { StoredEvent } from "@socrates/protocol";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { Draft } from "../lib/useSession.js";
import { CommandChips, type Command } from "./CommandChips.js";
import "./Composer.css";

type ErrorEvent = Extract<StoredEvent, { type: "error" }>;

export interface ComposerProps {
  running: boolean;
  /** The error that ended the latest turn. */
  error: ErrorEvent | null;
  /** Why the server refused the last answer. */
  rejected: string | null;
  onSend(text: string): void;
  onCancel(): void;
  onRetry(): void;
  /** An answer the server never took (rejected, withdrawn offline): put back in the box. */
  draft?: Draft | null;
  /** The answer behind a failed turn, offered for "Edit & retry". */
  retryText?: string | null;
  /** "chat": bottom bar; "notebook": the active "Your turn" cell. */
  variant?: "chat" | "notebook";
  /** Command chips to offer next to the input. */
  chips?: readonly Command[];
  /** Plain Enter sends (Shift+Enter for a newline); Ctrl/Cmd+Enter always sends. */
  enterToSend?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
}

function SendIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      aria-hidden="true"
    >
      <path d="M3 9h12M10 4l5 5-5 5" />
    </svg>
  );
}

/**
 * Answer box: locked while a turn runs (with Cancel); after a failed turn, offers Retry
 * and Edit & retry. An answer the server never took comes back as `draft` and refills an
 * empty box (also when the box mounts afresh), so a refusal never loses what was typed.
 */
export function Composer(props: ComposerProps) {
  const { running, error, rejected, variant = "chat", chips, draft, retryText } = props;
  const [text, setText] = useState(draft?.text ?? "");
  const input = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const canSend = !running && text.trim().length > 0;

  useEffect(() => {
    if (draft) setText((t) => (t.trim() ? t : draft.text));
  }, [draft]);

  const editAndRetry = () => {
    if (retryText) setText(retryText);
    input.current?.focus();
  };

  const submit = () => {
    if (!canSend) return;
    props.onSend(text.trim());
    setText("");
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.isComposing) return;
    if (e.metaKey || e.ctrlKey || (props.enterToSend && !e.shiftKey)) {
      e.preventDefault();
      submit();
    }
  };
  const chipRow = chips && chips.length > 0 && (
    <CommandChips commands={chips} disabled={running} onCommand={(c) => props.onSend(c)} />
  );
  const hint = props.enterToSend
    ? "Enter to send · Shift+Enter for a new line"
    : "Ctrl+Enter to submit";

  return (
    <div class={`composer composer-${variant}${running ? " is-running" : ""}`}>
      {error && !running && (
        <div class="composer-alert" role="alert">
          <div class="composer-alert-text">
            <strong>
              {error.message === "cancelled" ? "Turn cancelled." : "The tutor's turn failed."}
            </strong>
            {error.message !== "cancelled" && <span> {error.message}</span>}
            {error.detail && (
              <details>
                <summary>Details</summary>
                <pre>{error.detail}</pre>
              </details>
            )}
          </div>
          <div class="composer-alert-actions">
            {retryText && (
              <button type="button" class="btn" onClick={editAndRetry}>
                Edit &amp; retry
              </button>
            )}
            <button type="button" class="btn" onClick={props.onRetry}>
              Retry
            </button>
          </div>
        </div>
      )}
      {rejected && !running && (
        <div class="composer-alert" role="alert">
          <div class="composer-alert-text">The server did not take that answer: {rejected}.</div>
        </div>
      )}

      {variant === "chat" && chipRow}

      <div class="composer-box">
        <label for={id} class={variant === "notebook" ? "composer-label" : "sr-only"}>
          {variant === "notebook" ? "Your turn" : "Your answer"}
        </label>
        <textarea
          ref={input}
          id={id}
          aria-describedby={running ? undefined : `${id}-hint`}
          rows={variant === "notebook" ? 3 : 2}
          value={text}
          disabled={running}
          autoFocus={props.autoFocus}
          placeholder={
            props.placeholder ??
            (variant === "notebook"
              ? "Write your reasoning…"
              : "Reason it out — the tutor won't hint until you answer")
          }
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        {variant === "chat" && (
          <button
            type="button"
            class="send-icon"
            aria-label="Send answer"
            disabled={!canSend}
            onClick={submit}
          >
            <SendIcon />
          </button>
        )}
        {variant === "notebook" && (
          <div class="composer-actions">
            {chipRow}
            <span class="spacer" />
            {!running && (
              <button type="button" class="btn-primary" disabled={!canSend} onClick={submit}>
                Submit answer
              </button>
            )}
          </div>
        )}
      </div>

      {!running && (
        <span id={`${id}-hint`} class="composer-hint">
          {hint}
        </span>
      )}

      {running && (
        <div class="composer-running" role="status">
          <span class="thinking-dot" aria-hidden="true" />
          Tutor is thinking…
          <button type="button" class="btn" onClick={props.onCancel}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}
