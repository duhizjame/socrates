import { execFile, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { Health, TutorEvent } from "@socrates/protocol";
import { uiMcpConfig } from "@socrates/ui-mcp/config";
import { parseLine } from "../stream/parse.js";
import { CANCELLED, type HarnessAdapter, type TurnOptions, tutorDirFor } from "./adapter.js";
import { claudeTurnArgs } from "./claude-args.js";
import { renderUiProtocol } from "./ui-protocol.js";

const run = promisify(execFile);
const STDERR_TAIL_LINES = 20;
const KILL_GRACE_MS = 5_000;

export interface ClaudeCliOptions {
  /** Executable to run; default `claude` from PATH. */
  bin?: string;
  /**
   * Folder for the per-session `--mcp-config` files (`<sessionId>.json`), each pointing
   * ui-mcp at that session's tutor dir, and for the rendered UI protocol.
   */
  mcpConfigDir: string;
  /** The `prompt/ui-protocol.md` template, rendered with claude's tool names. */
  systemPromptPath: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

type ExitInfo = { code: number | null; error?: NodeJS.ErrnoException };

/** Runs one `claude -p` process per turn (spec §2, §3) and maps failures per spec §5. */
export class ClaudeCliAdapter implements HarnessAdapter {
  private readonly bin: string;
  private readonly log: (message: string) => void;
  /** The rendered UI protocol file, written once per adapter. */
  private systemPrompt?: Promise<string>;

  constructor(private readonly opts: ClaudeCliOptions) {
    this.bin = opts.bin ?? "claude";
    this.log = opts.log ?? console.warn;
  }

  async *runTurn(turn: TurnOptions): AsyncGenerator<TutorEvent> {
    const [mcpConfigPath, systemPromptPath] = await Promise.all([
      this.writeMcpConfig(turn),
      (this.systemPrompt ??= this.writeSystemPrompt().catch((error: unknown) => {
        this.systemPrompt = undefined; // retry next turn
        throw error;
      })),
    ]);
    const child = spawn(
      this.bin,
      claudeTurnArgs({
        input: turn.input,
        sessionId: turn.sessionId,
        isFirst: turn.isFirst,
        mcpConfigPath,
        systemPromptPath,
        contextDir: turn.contextDir,
      }),
      {
        cwd: turn.cwd,
        env: this.opts.env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const exited = new Promise<ExitInfo>((resolve) => {
      child.once("error", (error) => resolve({ code: null, error }));
      child.once("close", (code) => resolve({ code }));
    });

    const stderrTail: string[] = [];
    createInterface({ input: child.stderr }).on("line", (line) => {
      stderrTail.push(line);
      if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
    });

    let stopReason: "cancelled" | "timeout" | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = (reason: "cancelled" | "timeout") => {
      if (stopReason || child.exitCode !== null) return;
      stopReason = reason;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    };
    const onAbort = () => stop("cancelled");
    turn.signal.addEventListener("abort", onAbort, { once: true });
    if (turn.signal.aborted) onAbort();
    const timer = setTimeout(() => stop("timeout"), this.opts.timeoutMs);

    /** How the stream itself ended the turn, if it did. */
    let terminal: "turn-end" | "error" | undefined;
    try {
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        for (const event of parseLine(line, this.log)) {
          if (event.type === "turn-end" || event.type === "error") terminal = event.type;
          yield event;
        }
      }
      const { code, error } = await exited;
      if (stopReason === "cancelled") yield CANCELLED;
      else if (stopReason === "timeout") {
        yield { type: "error", message: `turn timed out after ${this.opts.timeoutMs / 1000}s` };
      } else if (error) {
        yield { type: "error", message: this.notFound(error) ?? error.message };
      } else if (code !== 0 && terminal !== "error") {
        yield {
          type: "error",
          message: `claude exited with code ${code}`,
          detail: stderrTail.join("\n"),
        };
      } else if (code === 0 && !terminal) {
        yield { type: "error", message: "claude exited without a result" };
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(killTimer);
      turn.signal.removeEventListener("abort", onAbort);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }

  async health(): Promise<Health> {
    const exec = (args: string[]) => run(this.bin, args, { env: this.opts.env, timeout: 15_000 });
    const [versionRun, authRun] = await Promise.allSettled([
      exec(["--version"]),
      exec(["auth", "status"]),
    ]);
    if (versionRun.status === "rejected") {
      const e = versionRun.reason as NodeJS.ErrnoException;
      return {
        ok: false,
        harness: "claude",
        message: this.notFound(e) ?? `claude --version failed: ${e.message}`,
      };
    }
    const version = versionRun.value.stdout.trim().split(/\s+/)[0];
    // `auth status` prints JSON (with account details we deliberately do not keep); it may
    // exit non-zero when logged out, so read stdout either way.
    const authStdout =
      authRun.status === "fulfilled"
        ? authRun.value.stdout
        : ((authRun.reason as { stdout?: string }).stdout ?? "");
    let loggedIn = false;
    try {
      loggedIn = (JSON.parse(authStdout) as { loggedIn?: unknown }).loggedIn === true;
    } catch {
      /* unreadable → treat as logged out */
    }
    return loggedIn
      ? { ok: true, harness: "claude", version }
      : {
          ok: false,
          harness: "claude",
          version,
          message:
            "The claude CLI is not logged in. Run `claude /login` on the host and restart, " +
            "or set CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) or ANTHROPIC_API_KEY in `.env`.",
        };
  }

  private notFound(error: NodeJS.ErrnoException): string | undefined {
    return error.code === "ENOENT" ? `claude CLI not found: ${this.bin}` : undefined;
  }

  private async writeSystemPrompt(): Promise<string> {
    const path = join(this.opts.mcpConfigDir, "ui-protocol.claude.md");
    const text = await renderUiProtocol(this.opts.systemPromptPath, "claude");
    await mkdir(this.opts.mcpConfigDir, { recursive: true });
    await writeFile(path, text);
    return path;
  }

  /** Writes this session's ui-mcp config (absolute paths: the CLI runs in the work dir). */
  private async writeMcpConfig(turn: TurnOptions): Promise<string> {
    const path = join(this.opts.mcpConfigDir, `${turn.sessionId}.json`);
    await mkdir(this.opts.mcpConfigDir, { recursive: true });
    await writeFile(path, JSON.stringify(uiMcpConfig({ tutorDir: tutorDirFor(turn) }), null, 2));
    return path;
  }
}
