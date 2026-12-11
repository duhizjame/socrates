import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TutorEvent } from "@socrates/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { CANCELLED } from "./adapter.js";
import { JsonlSessionPool } from "./jsonl-pool.js";

/**
 * Tiny Node script that speaks line-delimited JSON on stdin/stdout:
 * - Each stdin JSON line `{ text, action?, exitCode?, delayMs? }` produces one turn.
 * - Echoes `{"type":"text","text":"pid=<pid>:<text>"}` then `{"type":"turn-end"}` unless
 *   `action` asks for `"error"`, `"hang"`, `"crash"`, or `"silent-exit"`.
 */
function makeEchoCli(dir: string): string {
  const script = join(dir, "echo-cli.mjs");
  writeFileSync(
    script,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (raw) => {
  if (!raw.trim()) return;
  const msg = JSON.parse(raw);
  if (msg.delayMs) await new Promise((r) => setTimeout(r, msg.delayMs));
  if (msg.action === "hang") return;
  if (msg.action === "crash") {
    process.stderr.write("boom on stderr\\n");
    process.exit(msg.exitCode ?? 2);
  }
  if (msg.action === "silent-exit") {
    process.exit(0);
  }
  if (msg.action === "error") {
    process.stdout.write(JSON.stringify({ type: "error", message: "cli boom" }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ type: "text", text: \`pid=\${process.pid}:\${msg.text}\` }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn-end" }) + "\\n");
});
`,
  );
  return script;
}

async function collect(iter: AsyncIterable<TutorEvent>): Promise<TutorEvent[]> {
  const out: TutorEvent[] = [];
  for await (const e of iter) out.push(e);
  return out;
}

const parseEchoLine = (line: string): TutorEvent[] => {
  try {
    return [JSON.parse(line) as TutorEvent];
  } catch {
    return [];
  }
};

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("JsonlSessionPool", () => {
  const pools: JsonlSessionPool<unknown>[] = [];
  afterEach(async () => {
    await Promise.all(pools.splice(0).map((p) => p.close()));
  });

  function makePool<T = void>(idleMs = 60_000, killGraceMs = 200): JsonlSessionPool<T> {
    const pool = new JsonlSessionPool<T>({ name: "test-cli", idleMs, killGraceMs });
    pools.push(pool as JsonlSessionPool<unknown>);
    return pool;
  }

  it("reuses one warm process across consecutive turns for the same session (AC-1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-pool-"));
    const script = makeEchoCli(dir);
    const pool = makePool();
    let spawns = 0;

    const run = (text: string) =>
      collect(
        pool.runTurn({
          sessionId: "s1",
          timeoutMs: 5_000,
          signal: new AbortController().signal,
          stdinLine: JSON.stringify({ text }),
          spawn: () => {
            spawns++;
            return { bin: process.execPath, args: [script], cwd: dir };
          },
          createLineHandler: () => parseEchoLine,
        }),
      );

    const t1 = await run("hello");
    const t2 = await run("world");

    expect(spawns).toBe(1);
    const pid1 = (t1[0] as { text: string }).text.match(/^pid=(\d+):hello$/)?.[1];
    const pid2 = (t2[0] as { text: string }).text.match(/^pid=(\d+):world$/)?.[1];
    expect(pid1).toBeTruthy();
    expect(pid2).toBe(pid1);
    expect(t1.at(-1)).toEqual({ type: "turn-end" });
    expect(t2.at(-1)).toEqual({ type: "turn-end" });
  });

  it("evicts idle warm processes after idleMs and respawns on the next turn (AC-2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-pool-"));
    const script = makeEchoCli(dir);
    const pool = makePool(80);
    let spawns = 0;
    let disposed = 0;

    const run = (text: string) =>
      collect(
        pool.runTurn({
          sessionId: "s1",
          timeoutMs: 5_000,
          signal: new AbortController().signal,
          stdinLine: JSON.stringify({ text }),
          spawn: () => {
            spawns++;
            return {
              bin: process.execPath,
              args: [script],
              cwd: dir,
              onDispose: () => {
                disposed++;
              },
            };
          },
          createLineHandler: () => parseEchoLine,
        }),
      );

    const t1 = await run("first");
    const pid1 = Number((t1[0] as { text: string }).text.match(/^pid=(\d+):/)?.[1]);
    expect(isAlive(pid1)).toBe(true);

    await waitUntil(() => !isAlive(pid1));
    expect(disposed).toBe(1);

    const t2 = await run("second");
    const pid2 = Number((t2[0] as { text: string }).text.match(/^pid=(\d+):/)?.[1]);
    expect(spawns).toBe(2);
    expect(pid2).not.toBe(pid1);
    expect(t2.at(-1)).toEqual({ type: "turn-end" });
  });

  it("evicts and kills the process on abort, timeout, CLI error, and mid-turn crash (AC-3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-pool-"));
    const script = makeEchoCli(dir);
    const pool = makePool();
    let spawns = 0;

    const run = (payload: Record<string, unknown>, opts: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
      collect(
        pool.runTurn({
          sessionId: "s1",
          timeoutMs: opts.timeoutMs ?? 5_000,
          signal: opts.signal ?? new AbortController().signal,
          stdinLine: JSON.stringify(payload),
          spawn: () => {
            spawns++;
            return { bin: process.execPath, args: [script], cwd: dir };
          },
          createLineHandler: () => parseEchoLine,
        }),
      );

    // 1. Abort
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const aborted = await run({ action: "hang" }, { signal: ac.signal });
    expect(aborted).toEqual([CANCELLED]);

    // 2. Timeout (must spawn a fresh process)
    const timedOut = await run({ action: "hang" }, { timeoutMs: 80 });
    expect(timedOut).toEqual([{ type: "error", message: "turn timed out after 0.08s" }]);

    // 3. CLI terminal error
    const cliErr = await run({ action: "error" });
    expect(cliErr).toEqual([{ type: "error", message: "cli boom" }]);

    // 4. Mid-turn non-zero crash
    const crashed = await run({ action: "crash", exitCode: 3 });
    expect(crashed).toEqual([
      { type: "error", message: "test-cli exited with code 3", detail: "boom on stderr" },
    ]);

    // 5. Silent exit with code 0
    const silent = await run({ action: "silent-exit" });
    expect(silent).toEqual([{ type: "error", message: "test-cli exited without a result" }]);

    // 6. Next normal turn spawns cleanly and succeeds
    const ok = await run({ text: "recovered" });
    expect(ok.at(-1)).toEqual({ type: "turn-end" });
    expect(spawns).toBe(6);
  });

  it("reports ENOENT when the CLI binary does not exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-pool-"));
    const pool = makePool();
    const events = await collect(
      pool.runTurn({
        sessionId: "s1",
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        stdinLine: "{}",
        spawn: () => ({ bin: "/nonexistent/test-cli-bin", args: [], cwd: dir }),
        createLineHandler: () => parseEchoLine,
      }),
    );
    expect(events).toEqual([
      { type: "error", message: "test-cli CLI not found: /nonexistent/test-cli-bin" },
    ]);
  });

  it("recovers transparently when a warm process dies between turns (AC-4)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-pool-"));
    const script = makeEchoCli(dir);
    const pool = makePool();
    let spawns = 0;

    const run = (text: string) =>
      collect(
        pool.runTurn({
          sessionId: "s1",
          timeoutMs: 5_000,
          signal: new AbortController().signal,
          stdinLine: JSON.stringify({ text }),
          spawn: () => {
            spawns++;
            return { bin: process.execPath, args: [script], cwd: dir };
          },
          createLineHandler: () => parseEchoLine,
        }),
      );

    const t1 = await run("first");
    const pid1 = Number((t1[0] as { text: string }).text.match(/^pid=(\d+):/)?.[1]);
    // Kill externally while idle
    process.kill(pid1, "SIGKILL");
    await waitUntil(() => !isAlive(pid1));

    const t2 = await run("after-death");
    const pid2 = Number((t2[0] as { text: string }).text.match(/^pid=(\d+):/)?.[1]);
    expect(spawns).toBe(2);
    expect(pid2).not.toBe(pid1);
    expect(t2.at(-1)).toEqual({ type: "turn-end" });
  });

  it("terminates warm processes on closeSession and close (AC-5)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-pool-"));
    const script = makeEchoCli(dir);
    const pool = makePool();
    const disposed: string[] = [];

    const startSession = async (id: string) => {
      const events = await collect(
        pool.runTurn({
          sessionId: id,
          timeoutMs: 5_000,
          signal: new AbortController().signal,
          stdinLine: JSON.stringify({ text: id }),
          spawn: () => ({
            bin: process.execPath,
            args: [script],
            cwd: dir,
            onDispose: () => {
              disposed.push(id);
            },
          }),
          createLineHandler: () => parseEchoLine,
        }),
      );
      return Number((events[0] as { text: string }).text.match(/^pid=(\d+):/)?.[1]);
    };

    const pid1 = await startSession("s1");
    const pid2 = await startSession("s2");
    expect(isAlive(pid1)).toBe(true);
    expect(isAlive(pid2)).toBe(true);

    await pool.closeSession("s1");
    expect(isAlive(pid1)).toBe(false);
    expect(isAlive(pid2)).toBe(true);
    expect(disposed).toEqual(["s1"]);

    await pool.close();
    expect(isAlive(pid2)).toBe(false);
    expect(disposed).toEqual(["s1", "s2"]);
  });
});
