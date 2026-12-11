import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { TutorEvent } from "@socrates/protocol";
import { CANCELLED } from "./adapter.js";

const STDERR_TAIL_LINES = 20;
const KILL_GRACE_MS = 5_000;

export interface JsonlTurnOptions {
  /** CLI name used in error messages, e.g. `claude`. */
  name: string;
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
  /** Maps one stdout line (a stream-json record) to the turn's events. */
  onLine(line: string): TutorEvent[] | Promise<TutorEvent[]>;
  /** How long a stopped process group gets between SIGTERM and SIGKILL (default 5 s). */
  killGraceMs?: number;
}

/**
 * Runs one CLI turn whose stdout is JSON lines and streams the events `onLine` makes of
 * them, then one `error` if the process did not end the turn itself (cancelled, timed
 * out, missing, crashed, or exited without a result). The CLI runs in its own process
 * group, so a stop (SIGTERM, then SIGKILL after a grace) also reaches whatever it spawned,
 * and anything it leaves behind is killed when it exits: a leftover holding the stdout
 * pipe would otherwise keep the turn open.
 */
export async function* runJsonlTurn(o: JsonlTurnOptions): AsyncGenerator<TutorEvent> {
  const graceMs = o.killGraceMs ?? KILL_GRACE_MS;
  const child = spawn(o.bin, o.args, {
    cwd: o.cwd,
    env: o.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  /** Signals the CLI's whole process group; false once nothing in it is left. */
  const killGroup = (signal: NodeJS.Signals): boolean => {
    if (child.pid === undefined) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      return child.kill(signal); // no process groups here: the CLI alone
    }
  };
  const exited = new Promise<{ code: number | null; error?: NodeJS.ErrnoException }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }));
    child.once("close", (code) => resolve({ code }));
  });
  // `close` waits for the pipes, which leftovers may hold open. Once the CLI is gone there
  // is nothing left to shut down cleanly: kill what remains of its group at once.
  child.once("exit", () => killGroup("SIGKILL"));

  const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stderr = createInterface({ input: child.stderr });
  const stderrTail: string[] = [];
  stderr.on("line", (line) => {
    stderrTail.push(line);
    if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
  });

  let stopReason: "cancelled" | "timeout" | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  /** SIGTERM to the group, SIGKILL after the grace if the CLI has not exited by then. */
  const stop = (reason: "cancelled" | "timeout") => {
    if (stopReason || child.exitCode !== null || child.signalCode !== null) return;
    stopReason = reason;
    if (killGroup("SIGTERM")) killTimer = setTimeout(() => killGroup("SIGKILL"), graceMs);
  };
  const onAbort = () => stop("cancelled");
  o.signal.addEventListener("abort", onAbort, { once: true });
  if (o.signal.aborted) onAbort();
  const timer = setTimeout(() => stop("timeout"), o.timeoutMs);

  /** How the stream itself ended the turn, if it did. */
  let terminal: "turn-end" | "error" | undefined;
  try {
    for await (const line of stdout) {
      for (const event of await o.onLine(line)) {
        if (event.type === "turn-end" || event.type === "error") terminal = event.type;
        yield event;
      }
    }
    const { code, error } = await exited;
    if (stopReason === "cancelled") yield CANCELLED;
    else if (stopReason === "timeout") {
      yield { type: "error", message: `turn timed out after ${o.timeoutMs / 1000}s` };
    } else if (error) {
      const message = error.code === "ENOENT" ? `${o.name} CLI not found: ${o.bin}` : error.message;
      yield { type: "error", message };
    } else if (code !== 0 && terminal !== "error") {
      yield {
        type: "error",
        message: `${o.name} exited with code ${code}`,
        detail: stderrTail.join("\n"),
      };
    } else if (code === 0 && !terminal) {
      yield { type: "error", message: `${o.name} exited without a result` };
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    o.signal.removeEventListener("abort", onAbort);
    // Nothing of the turn outlives it: leftovers, or the CLI itself when the turn ended
    // early (the consumer stopped reading, or onLine threw).
    killGroup("SIGKILL");
    stdout.close();
    stderr.close();
  }
}
