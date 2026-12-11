import { join } from "node:path";
import { TUTOR_DIR_NAME, type Health, type TutorEvent } from "@socrates/protocol";

export interface TurnOptions {
  sessionId: string;
  /** The tutor's working directory for this session. */
  cwd: string;
  /**
   * Private per-session folder for the adapter's own bookkeeping (e.g. agy's conversation
   * id), outside the tutor's working directory. May not exist yet.
   */
  stateDir: string;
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
  /** Stops and evicts any warm CLI process for `sessionId`. */
  closeSession?(sessionId: string): Promise<void>;
  /** Stops and evicts all warm CLI processes (called on server shutdown). */
  close?(): Promise<void>;
}

export const CANCELLED: TutorEvent = { type: "error", message: "cancelled" };

/** Where `create_tutor_file` writes for this turn: `<contextDir ?? cwd>/tutor-data`. */
export const tutorDirFor = (turn: Pick<TurnOptions, "cwd" | "contextDir">): string =>
  join(turn.contextDir ?? turn.cwd, TUTOR_DIR_NAME);
