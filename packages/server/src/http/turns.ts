import type {
  ServerMessage,
  SessionMeta,
  SkillMap,
  StoredEvent,
  TutorEvent,
} from "@socrates/protocol";
import type { HarnessAdapter } from "../harness/index.js";
import { quizzedSkills } from "../review/schedule.js";
import { applyCourseMap, writeBackReviewMap } from "../review/writeback.js";
import type { Store } from "../store/store.js";
import { isCliResultError } from "../stream/result-error.js";
import { openingPrompt } from "./opening.js";

export type Broadcast = (message: ServerMessage) => void;

export interface TurnRunnerOptions {
  store: Store;
  harness: HarnessAdapter;
  broadcast: Broadcast;
  now: () => Date;
  log: (message: string) => void;
}

/** Why an answer was not started, sent back to the client as `rejected`. */
export type Rejection =
  | "unknown session"
  | "a turn is already running"
  | "the session has already started"
  | "nothing to start";

type Kind = SessionMeta["kind"];

/** One running turn's bookkeeping. */
interface Turn {
  id: string;
  kind: Kind;
  /** Seq the next stored event gets, carried by `text-delta`s; known once the answer is stored. */
  nextSeq: number;
  /** Ending events (`turn-end` / `error`), stored but held back from broadcast. */
  ending: ServerMessage[];
  /** Ids of the questions asked this turn: the tutor sometimes repeats a call verbatim. */
  questionIds: Set<string>;
  /** Kinds of tutor output the harness produced this turn. */
  output: Set<StoredEvent["type"]>;
  /** The harness's own ending event, if it sent one. */
  end?: TutorEvent;
}

/** Abort reason of turns stopped because the server is shutting down. */
const SHUTDOWN = new Error("server shutting down");
/** Abort reason of turns stopped because their session is being deleted. */
const DELETED = new Error("session deleted");

/** The `cancelled` error an adapter ends an aborted turn with. */
const isCancelled = (e: TutorEvent) => e.type === "error" && e.message === "cancelled";

/** Recorded when a turn ends without anything the learner can read or answer. */
const EMPTY_TURN: TutorEvent = {
  type: "error",
  message: "The tutor finished without a reply. Send your answer again to try again.",
};

/**
 * Whether the turn created (or proved) the CLI conversation, so later turns `--resume` it.
 * A completed turn did; otherwise any tutor output did (it was cancelled, timed out or
 * crashed mid-conversation), except when the CLI's own `result` reported the error: a
 * usage-limit or startup failure prints a canned text but leaves no conversation behind,
 * so only real work (tool calls, UI calls) proves one then.
 */
function startedConversation(turn: Turn): boolean {
  if (turn.end?.type === "turn-end") return true;
  if (turn.end && isCliResultError(turn.end)) return [...turn.output].some((t) => t !== "text");
  return turn.output.size > 0;
}

/**
 * The same judgement for sessions stored before `cliStarted` existed, from their history:
 * some turn produced tutor output and did not end in an error other than a cancel. The
 * error's origin is not stored, so a usage-limit turn (text, then error) does not count.
 */
function historyStartedConversation(events: readonly StoredEvent[]): boolean {
  let output = false;
  for (const e of events) {
    if (e.type === "turn-end") return true;
    if (output && isCancelled(e)) return true;
    output = e.type !== "user-answer" && e.type !== "error";
  }
  return output; // the last turn was cut off (crash, shutdown) after tutor output
}

/**
 * Runs tutor turns (spec §4 "One turn"): one turn per session at a time; every event is
 * persisted (except `text-delta`) and then broadcast; `skill-map` also updates map.json
 * and the review schedule.
 */
export class TurnRunner {
  private readonly running = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  /** Sessions known to have a CLI conversation; saves re-reading meta and history. */
  private readonly started = new Set<string>();
  /** Sessions being deleted: no new turn may start. */
  private readonly deleting = new Set<string>();

  constructor(private readonly opts: TurnRunnerOptions) {}

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  /**
   * Starts the session's opening turn (again, if it failed): its last synthetic prompt, or
   * for a course without one the opening prompt. Refused once the learner has answered.
   */
  async start(sessionId: string): Promise<Rejection | null> {
    const meta = await this.opts.store.findMeta(sessionId);
    if (!meta || this.deleting.has(sessionId)) return "unknown session";
    if (this.running.has(sessionId)) return "a turn is already running";
    const answers = (await this.opts.store.readEvents(sessionId)).filter(
      (e) => e.type === "user-answer",
    );
    if (answers.some((e) => !e.synthetic)) return "the session has already started";
    const prompt = answers.at(-1)?.text ?? (meta.kind === "course" ? openingPrompt(meta) : null);
    if (prompt === null) return "nothing to start";
    return this.answer(sessionId, prompt, { synthetic: true });
  }

  /**
   * Starts a turn in the background, or says why it cannot start. A `synthetic` input is
   * the server's own prompt, stored so views can hide it.
   */
  async answer(
    sessionId: string,
    text: string,
    opts: { synthetic?: boolean } = {},
  ): Promise<Rejection | null> {
    if (this.deleting.has(sessionId)) return "unknown session";
    if (this.running.has(sessionId)) return "a turn is already running";
    // Claim the lock before any await so a concurrent answer is rejected.
    const controller = new AbortController();
    let release!: () => void;
    const done = new Promise<void>((resolve) => (release = resolve));
    this.running.set(sessionId, { controller, done });
    const unlock = () => {
      this.running.delete(sessionId);
      release();
    };
    const meta = await this.opts.store.findMeta(sessionId);
    if (!meta) {
      unlock();
      return "unknown session";
    }
    const synthetic = opts.synthetic === true;
    void this.run(sessionId, meta, text, synthetic, controller.signal).then((ending) => {
      // Free the session before clients hear the turn ended, so they can answer at once.
      unlock();
      for (const message of ending) this.opts.broadcast(message);
    });
    return null;
  }

  /** Aborts the session's running turn, if any; the turn ends with a `cancelled` error. */
  cancel(sessionId: string): void {
    this.running.get(sessionId)?.controller.abort();
  }

  /**
   * Deletes a session with `remove`, after stopping its running turn (without recording a
   * cancel) and while refusing new answers, so nothing writes to it as it goes.
   */
  async delete(sessionId: string, remove: () => Promise<void>): Promise<void> {
    this.deleting.add(sessionId);
    try {
      const turn = this.running.get(sessionId);
      turn?.controller.abort(DELETED);
      await turn?.done;
      await this.opts.harness.closeSession?.(sessionId);
      await remove();
      this.started.delete(sessionId);
    } finally {
      this.deleting.delete(sessionId);
    }
  }

  /**
   * Aborts every running turn and waits for them to finish. Unlike `cancel`, the learner
   * did not stop these turns, so they end without a `cancelled` error: the history shows
   * an interrupted turn, which the next answer simply continues.
   */
  async close(): Promise<void> {
    const turns = [...this.running.values()];
    for (const t of turns) t.controller.abort(SHUTDOWN);
    await Promise.all(turns.map((t) => t.done));
    await this.opts.harness.close?.();
  }

  /**
   * Runs the turn; returns its ending events (`turn-end` / `error`), already persisted but
   * not yet broadcast, because the harness may still be shutting the CLI down.
   */
  private async run(
    id: string,
    meta: SessionMeta,
    text: string,
    synthetic: boolean,
    signal: AbortSignal,
  ) {
    const { store, harness, now, log } = this.opts;
    const { kind, contextDir } = meta;
    const turn: Turn = {
      id,
      kind,
      nextSeq: 0,
      ending: [],
      questionIds: new Set(),
      output: new Set(),
    };
    let isFirst = true;
    try {
      const at = now().toISOString();
      [isFirst] = await Promise.all([
        this.isFirstTurn(meta),
        this.emit(turn, { type: "user-answer", text, at, ...(synthetic && { synthetic }) }),
        store.updateMeta(id, { lastActiveAt: at }),
      ]);

      const events = harness.runTurn({
        sessionId: id,
        cwd: store.workDir(id),
        stateDir: store.stateDir(id),
        ...(contextDir ? { contextDir } : {}),
        input: text,
        isFirst,
        signal,
      });
      for await (const event of events) {
        if ((signal.reason === SHUTDOWN || signal.reason === DELETED) && isCancelled(event)) {
          continue;
        }
        await this.handle(turn, event);
      }
      const replied = turn.output.has("text") || turn.output.has("question");
      if (turn.end?.type === "turn-end" && !replied) await this.emit(turn, EMPTY_TURN);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`turn ${id} failed: ${message}`);
      await this.emit(turn, { type: "error", message }).catch((e: unknown) =>
        log(`turn ${id}: could not record the error: ${String(e)}`),
      );
    }
    if (!isFirst || startedConversation(turn)) {
      this.started.add(id);
      if (!meta.cliStarted) {
        await store
          .updateMeta(id, { cliStarted: true })
          .catch((e: unknown) => log(`turn ${id}: could not record cliStarted: ${String(e)}`));
      }
    }
    return turn.ending;
  }

  /** First turn of the CLI conversation: create it rather than `--resume` it. */
  private async isFirstTurn(meta: SessionMeta): Promise<boolean> {
    if (meta.cliStarted || this.started.has(meta.id)) return false;
    return !historyStartedConversation(await this.opts.store.readEvents(meta.id));
  }

  /** Records what the harness produced, then emits it; a repeated question is dropped. */
  private async handle(turn: Turn, event: TutorEvent) {
    if (event.type === "question") {
      if (turn.questionIds.has(event.question.id)) {
        this.opts.log(`turn ${turn.id}: dropping repeated question ${event.question.id}`);
        return;
      }
      turn.questionIds.add(event.question.id);
    }
    if (event.type === "turn-end" || event.type === "error") {
      turn.end = event;
    } else if (event.type !== "text-delta" && event.type !== "user-answer") {
      turn.output.add(event.type);
    }
    await this.emit(turn, event);
  }

  /**
   * Persists the event, then broadcasts it with its seq, so a client that sees an event
   * can rely on a later `GET` holding it. A skill map is applied before its event is
   * stored, so map.json is never older than a history that contains the map. Ending events
   * are collected into `turn.ending` instead of broadcast.
   */
  private async emit(turn: Turn, event: TutorEvent) {
    const { id } = turn;
    let seq = turn.nextSeq;
    if (event.type !== "text-delta") {
      if (event.type === "skill-map") await this.applyMap(id, turn.kind, event.map);
      seq = await this.opts.store.appendEvent(id, event);
      turn.nextSeq = seq + 1;
    }
    const message: ServerMessage = { type: "event", sessionId: id, seq, event };
    if (event.type === "turn-end" || event.type === "error") turn.ending.push(message);
    else this.opts.broadcast(message);
  }

  /**
   * Course maps reschedule the course; review maps write back to their source courses. In
   * both, the skills quizzed since the last map (focused when the learner answered) count as
   * drilled, so a held level still reschedules them, while the skill the focus moves on to
   * keeps its due date until it has been quizzed too.
   */
  private async applyMap(id: string, kind: Kind, map: SkillMap) {
    const { store, now, log } = this.opts;
    const drilled = quizzedSkills(await store.readEvents(id));
    if (kind === "course") return applyCourseMap(store, id, map, now(), drilled);
    await Promise.all([
      store.writeMap(id, map),
      writeBackReviewMap(store, map, drilled, now(), log),
    ]);
  }
}
