import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { TutorEvent } from "@socrates/protocol";
import { CANCELLED } from "./adapter.js";

const STDERR_TAIL_LINES = 20;
const DEFAULT_IDLE_MS = 900_000;
const DEFAULT_KILL_GRACE_MS = 5_000;

export interface JsonlSessionPoolOptions {
  /** CLI name used in error messages, e.g. `claude` or `agy`. */
  name: string;
  /** Idle TTL before a warm process is evicted (default 15 min). */
  idleMs?: number;
  /** Grace period between SIGTERM and SIGKILL when stopping a process group (default 5 s). */
  killGraceMs?: number;
}

export interface SpawnSpec<TContext = void> {
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Optional per-process state (e.g. Agy's `UiEventLogReader`). */
  context?: TContext;
  /** Optional cleanup called once when this process exits or is evicted. */
  onDispose?: () => Promise<void> | void;
}

export interface PoolTurnRequest<TContext = void> {
  sessionId: string;
  timeoutMs: number;
  signal: AbortSignal;
  /** Single NDJSON line (without trailing newline) sent to the CLI's stdin. */
  stdinLine: string;
  /** Called only on cold start (or transparent respawn after idle death). */
  spawn: () => Promise<SpawnSpec<TContext>> | SpawnSpec<TContext>;
  /** Called per turn to map stdout lines to TutorEvents, receiving the process context. */
  createLineHandler: (context: TContext) => (line: string) => TutorEvent[] | Promise<TutorEvent[]>;
}

/** Single-reader async line queue over one persistent `child.stdout` stream. */
class StdoutLineQueue {
  private readonly rl: Interface;
  private readonly buffered: string[] = [];
  private waiter?: (line: string | null) => void;
  private ended = false;

  constructor(stdout: Readable) {
    this.rl = createInterface({ input: stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      if (this.waiter) {
        const resolve = this.waiter;
        this.waiter = undefined;
        resolve(line);
      } else {
        this.buffered.push(line);
      }
    });
    this.rl.once("close", () => {
      this.ended = true;
      if (this.waiter) {
        const resolve = this.waiter;
        this.waiter = undefined;
        resolve(null);
      }
    });
  }

  next(): Promise<string | null> {
    if (this.buffered.length > 0) return Promise.resolve(this.buffered.shift()!);
    if (this.ended) return Promise.resolve(null);
    return new Promise<string | null>((resolve) => {
      this.waiter = resolve;
    });
  }

  close(): void {
    this.rl.close();
  }
}

interface WarmProcess<TContext> {
  readonly bin: string;
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly context: TContext;
  readonly lines: StdoutLineQueue;
  readonly stderr: Interface;
  readonly stderrTail: string[];
  readonly exited: Promise<{ code: number | null; error?: NodeJS.ErrnoException }>;
  readonly killGroup: (signal: NodeJS.Signals) => boolean;
  readonly dispose: () => Promise<void>;
  dead: boolean;
  busy: boolean;
  idleTimer?: NodeJS.Timeout;
}

/**
 * Manages one warm `--input-format stream-json --output-format stream-json` CLI process per
 * active session. Clean `turn-end` keeps the process alive until `idleMs` elapses; any error,
 * abort, timeout, or unexpected exit tears down the process group and evicts the entry.
 */
export class JsonlSessionPool<TContext = void> {
  private readonly name: string;
  private readonly idleMs: number;
  private readonly killGraceMs: number;
  private readonly sessions = new Map<string, WarmProcess<TContext>>();

  constructor(opts: JsonlSessionPoolOptions) {
    this.name = opts.name;
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  }

  async *runTurn(req: PoolTurnRequest<TContext>): AsyncGenerator<TutorEvent> {
    if (req.signal.aborted) {
      await this.closeSession(req.sessionId);
      yield CANCELLED;
      return;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      let entry = this.sessions.get(req.sessionId);
      let reused = false;

      if (entry && !entry.dead) {
        reused = true;
      } else {
        if (entry) {
          this.sessions.delete(req.sessionId);
          await this.terminate(entry);
        }
        entry = this.spawnProcess(req.sessionId, await req.spawn());
        this.sessions.set(req.sessionId, entry);
      }

      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
      entry.busy = true;

      const onLine = req.createLineHandler(entry.context);
      let stopReason: "cancelled" | "timeout" | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const stop = (reason: "cancelled" | "timeout") => {
        if (stopReason || entry.dead) return;
        stopReason = reason;
        if (entry.killGroup("SIGTERM")) {
          killTimer = setTimeout(() => entry.killGroup("SIGKILL"), this.killGraceMs);
          killTimer.unref();
        }
      };

      const onAbort = () => stop("cancelled");
      req.signal.addEventListener("abort", onAbort, { once: true });
      if (req.signal.aborted) onAbort();
      const timeoutTimer = setTimeout(() => stop("timeout"), req.timeoutMs);

      let terminal: "turn-end" | "error" | undefined;
      let sawLine = false;
      let keepWarm = false;
      let retryDeadWarm = false;

      try {
        try {
          await writeLine(entry.child.stdin, req.stdinLine);
        } catch {
          if (reused && !stopReason) {
            retryDeadWarm = true;
          }
          // On a fresh spawn, let `await entry.exited` below surface the real error (e.g. ENOENT).
        }

        if (!retryDeadWarm) {
          for (;;) {
            const line = await entry.lines.next();
            if (line === null) break;
            sawLine = true;
            for (const event of await onLine(line)) {
              if (event.type === "turn-end" || event.type === "error") terminal = event.type;
              yield event;
            }
            if (terminal) break;
          }
        }

        if (retryDeadWarm || (!sawLine && !terminal && !stopReason && reused)) {
          retryDeadWarm = true;
        } else if (terminal === "turn-end" && !stopReason) {
          keepWarm = true;
          this.scheduleIdle(req.sessionId, entry);
          return;
        } else if (terminal === "error" && !stopReason) {
          // CLI already emitted its terminal error event; evict the process in finally.
          return;
        } else {
          const { code, error } = await entry.exited;
          if (stopReason === "cancelled") {
            yield CANCELLED;
          } else if (stopReason === "timeout") {
            yield { type: "error", message: `turn timed out after ${req.timeoutMs / 1000}s` };
          } else if (error) {
            const message =
              error.code === "ENOENT" ? `${this.name} CLI not found: ${entry.bin}` : error.message;
            yield { type: "error", message };
          } else if (code !== 0) {
            yield {
              type: "error",
              message: `${this.name} exited with code ${code}`,
              detail: entry.stderrTail.join("\n"),
            };
          } else {
            yield { type: "error", message: `${this.name} exited without a result` };
          }
          return;
        }
      } finally {
        clearTimeout(timeoutTimer);
        clearTimeout(killTimer);
        req.signal.removeEventListener("abort", onAbort);
        entry.busy = false;
        if (!keepWarm) {
          if (this.sessions.get(req.sessionId) === entry) {
            this.sessions.delete(req.sessionId);
          }
          await this.terminate(entry);
        }
      }

      if (!retryDeadWarm) return;
    }
  }

  /** Stops and evicts the warm process for `sessionId`, if any. */
  async closeSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    this.sessions.delete(sessionId);
    await this.terminate(entry);
  }

  /** Stops and evicts all warm processes in the pool. */
  async close(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.closeSession(id)));
  }

  private spawnProcess(sessionId: string, spec: SpawnSpec<TContext>): WarmProcess<TContext> {
    const child = spawn(spec.bin, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    // Prevent unhandled 'error' events (e.g. EPIPE) when writing to a dying child.
    child.stdin.on("error", () => {});

    const killGroup = (signal: NodeJS.Signals): boolean => {
      if (child.pid === undefined) return false;
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        return child.kill(signal);
      }
    };

    const lines = new StdoutLineQueue(child.stdout);
    const stderr = createInterface({ input: child.stderr });
    const stderrTail: string[] = [];
    stderr.on("line", (line) => {
      stderrTail.push(line);
      if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
    });

    let disposePromise: Promise<void> | undefined;
    const dispose = (): Promise<void> => {
      disposePromise ??= Promise.resolve()
        .then(() => {
          lines.close();
          stderr.close();
          return spec.onDispose?.();
        })
        .catch(() => {});
      return disposePromise;
    };

    const entry: WarmProcess<TContext> = {
      bin: spec.bin,
      child,
      context: spec.context as TContext,
      lines,
      stderr,
      stderrTail,
      exited: new Promise<{ code: number | null; error?: NodeJS.ErrnoException }>((resolve) => {
        child.once("error", (error) => {
          entry.dead = true;
          resolve({ code: null, error });
        });
        child.once("close", (code) => {
          entry.dead = true;
          resolve({ code });
        });
      }),
      killGroup,
      dispose,
      dead: false,
      busy: false,
    };

    // Once the CLI exits, kill any leftovers in its process group so pipes do not stay open.
    child.once("exit", () => {
      entry.dead = true;
      killGroup("SIGKILL");
      if (!entry.busy) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
        if (this.sessions.get(sessionId) === entry) {
          this.sessions.delete(sessionId);
        }
        void dispose();
      }
    });

    return entry;
  }

  private scheduleIdle(sessionId: string, entry: WarmProcess<TContext>): void {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (entry.busy) return;
      if (this.sessions.get(sessionId) === entry) {
        this.sessions.delete(sessionId);
      }
      void this.terminate(entry);
    }, this.idleMs);
    entry.idleTimer.unref();
  }

  private async terminate(entry: WarmProcess<TContext>): Promise<void> {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    let killTimer: NodeJS.Timeout | undefined;
    if (!entry.dead && entry.child.exitCode === null && entry.child.signalCode === null) {
      if (entry.killGroup("SIGTERM")) {
        killTimer = setTimeout(() => entry.killGroup("SIGKILL"), this.killGraceMs);
        killTimer.unref();
      }
    }
    try {
      await entry.exited;
    } finally {
      clearTimeout(killTimer);
      entry.killGroup("SIGKILL");
      await entry.dispose();
    }
  }
}

function writeLine(stdin: Writable, line: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (stdin.destroyed || stdin.writableEnded) {
      reject(new Error("stdin closed"));
      return;
    }
    stdin.write(`${line}\n`, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}
