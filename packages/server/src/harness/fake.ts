import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { Health, TutorEvent } from "@socrates/protocol";
import { parseLine } from "../stream/parse.js";
import { CANCELLED, type HarnessAdapter, type TurnOptions } from "./adapter.js";

/**
 * Replays recorded stream-json fixtures, one file per turn (the last one repeats), with a
 * cursor per session: every new session starts again at the first fixture.
 * Used by server and UI tests and by `HARNESS=fake` for UI work without API calls.
 */
export class FakeHarness implements HarnessAdapter {
  /** Every turn run, across sessions. */
  readonly calls: TurnOptions[] = [];
  /** Turns run so far per session id. */
  private readonly turns = new Map<string, number>();

  constructor(
    private readonly fixtures: string[],
    private readonly opts: { lineDelayMs?: number } = {},
  ) {}

  async *runTurn(turn: TurnOptions): AsyncGenerator<TutorEvent> {
    this.calls.push(turn);
    const n = (this.turns.get(turn.sessionId) ?? 0) + 1;
    this.turns.set(turn.sessionId, n);
    const file = this.fixtures[Math.min(n, this.fixtures.length) - 1];
    if (!file) throw new Error("FakeHarness has no fixtures");
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (this.opts.lineDelayMs) await sleep(this.opts.lineDelayMs);
      if (turn.signal.aborted) {
        yield CANCELLED;
        return;
      }
      yield* parseLine(line);
    }
  }

  async health(): Promise<Health> {
    return { ok: true, harness: "fake", version: "fake" };
  }
}
