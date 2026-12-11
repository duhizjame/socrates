import type {
  ServerMessage,
  SessionMeta,
  SkillMap,
  StoredEvent,
  TutorEvent,
} from "@socrates/protocol";
import type { HarnessAdapter } from "../harness/index.js";
import { scheduleSkills } from "../review/schedule.js";
import { writeBackReviewMap } from "../review/writeback.js";
import type { Store } from "../store/store.js";

export type Broadcast = (message: ServerMessage) => void;

export interface TurnRunnerOptions {
  store: Store;
  harness: HarnessAdapter;
  broadcast: Broadcast;
  now: () => Date;
  log: (message: string) => void;
}

/** Why an answer was not started, sent back to the client as `rejected`. */
export type Rejection = "unknown session" | "a turn is already running";

type Kind = SessionMeta["kind"];

/** One running turn's bookkeeping. */
interface Turn {
  id: string;
  kind: Kind;
  /** Seq the next stored event gets, carried by `text-delta`s; known once the answer is stored. */
  nextSeq: number;
  /** Ending events (`turn-end` / `error`), stored but held back from broadcast. */
  ending: ServerMessage[];
}

/**
 * Whether the CLI conversation exists, so the turn must `--resume`: any stored tutor
 * output proves it. Errors alone do not (e.g. the CLI was missing or not logged in).
 */
const isTutorOutput = (e: StoredEvent) => e.type !== "user-answer" && e.type !== "error";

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
  /** Sessions known to have a CLI conversation; saves re-reading their history. */
  private readonly started = new Set<string>();

  constructor(private readonly opts: TurnRunnerOptions) {}

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  /** Starts a turn in the background, or says why it cannot start. */
  async answer(sessionId: string, text: string): Promise<Rejection | null> {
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
    void this.run(sessionId, meta, text, controller.signal).then((ending) => {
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

  /** Aborts every running turn and waits for them to finish. */
  async close(): Promise<void> {
    const turns = [...this.running.values()];
    for (const t of turns) t.controller.abort();
    await Promise.all(turns.map((t) => t.done));
  }

  /**
   * Runs the turn; returns its ending events (`turn-end` / `error`), already persisted but
   * not yet broadcast, because the harness may still be shutting the CLI down.
   */
  private async run(id: string, meta: SessionMeta, text: string, signal: AbortSignal) {
    const { store, harness, now, log } = this.opts;
    const { kind, contextDir } = meta;
    const turn: Turn = { id, kind, nextSeq: 0, ending: [] };
    try {
      const at = now().toISOString();
      const [isFirst] = await Promise.all([
        this.isFirstTurn(id),
        this.emit(turn, { type: "user-answer", text, at }),
        store.updateMeta(id, { lastActiveAt: at }),
      ]);

      const events = harness.runTurn({
        sessionId: id,
        cwd: store.workDir(id),
        ...(contextDir ? { contextDir } : {}),
        input: text,
        isFirst,
        signal,
      });
      for await (const event of events) await this.emit(turn, event);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`turn ${id} failed: ${message}`);
      await this.emit(turn, { type: "error", message }).catch((e: unknown) =>
        log(`turn ${id}: could not record the error: ${String(e)}`),
      );
    }
    return turn.ending;
  }

  private async isFirstTurn(id: string): Promise<boolean> {
    if (this.started.has(id)) return false;
    return !(await this.opts.store.readEvents(id)).some(isTutorOutput);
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
      if (isTutorOutput(event)) this.started.add(id);
      if (event.type === "skill-map") await this.applyMap(id, turn.kind, event.map);
      seq = await this.opts.store.appendEvent(id, event);
      turn.nextSeq = seq + 1;
    }
    const message: ServerMessage = { type: "event", sessionId: id, seq, event };
    if (event.type === "turn-end" || event.type === "error") turn.ending.push(message);
    else this.opts.broadcast(message);
  }

  /**
   * Course maps reschedule the course. Review maps write back to their source courses; the
   * skill the previous review map focused on has been quizzed since, so it counts as drilled.
   */
  private async applyMap(id: string, kind: Kind, map: SkillMap) {
    const { store, now, log } = this.opts;
    if (kind === "course") {
      await Promise.all([
        store.writeMap(id, map),
        store.updateReview((state) => ({ ...state, [id]: scheduleSkills(state[id], map, now()) })),
      ]);
      return;
    }
    const previous = await store.readMap(id);
    const drilled = new Set(previous?.skills.filter((s) => s.focus).map((s) => s.id));
    await Promise.all([
      store.writeMap(id, map),
      writeBackReviewMap(store, map, drilled, now(), log),
    ]);
  }
}
