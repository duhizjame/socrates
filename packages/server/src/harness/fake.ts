import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { Health, TutorEvent } from "@socrates/protocol";
import { parseLine } from "../stream/parse.js";
import { CANCELLED, type HarnessAdapter, type TurnOptions } from "./adapter.js";

/**
 * Replays recorded stream-json fixtures, one file per turn (the last one repeats).
 * Used by server and UI tests and by `HARNESS=fake` for UI work without API calls.
 */
export class FakeHarness implements HarnessAdapter {
  readonly calls: TurnOptions[] = [];

  constructor(
    private readonly fixtures: string[],
    private readonly opts: { lineDelayMs?: number } = {},
  ) {}

  async *runTurn(turn: TurnOptions): AsyncGenerator<TutorEvent> {
    this.calls.push(turn);
    const file = this.fixtures[Math.min(this.calls.length, this.fixtures.length) - 1];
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
