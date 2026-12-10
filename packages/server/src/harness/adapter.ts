import type { Health, TutorEvent } from "@socrates/protocol";

export interface TurnOptions {
  sessionId: string;
  /** The tutor's working directory for this session. */
  cwd: string;
  /** Optional read-only reference directory passed to the CLI via `--add-dir`. */
  contextDir?: string;
  input: string;
  /** First turn of the session: create the CLI conversation instead of resuming it. */
  isFirst: boolean;
  signal: AbortSignal;
}

/** One coding-agent CLI driven turn by turn (spec §3). */
export interface HarnessAdapter {
  /** Streams the turn's events; always ends with `turn-end` or `error`. */
  runTurn(opts: TurnOptions): AsyncIterable<TutorEvent>;
  health(): Promise<Health>;
}

export const CANCELLED: TutorEvent = { type: "error", message: "cancelled" };
