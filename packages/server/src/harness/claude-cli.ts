import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Health, TutorEvent } from "@socrates/protocol";
import { uiMcpConfig } from "@socrates/ui-mcp/config";
import { parseLine } from "../stream/parse.js";
import { type HarnessAdapter, type TurnOptions, tutorDirFor } from "./adapter.js";
import { claudeTurnArgs } from "./claude-args.js";
import { runJsonlTurn } from "./spawn-jsonl.js";
import { renderUiProtocol } from "./ui-protocol.js";

const run = promisify(execFile);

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
    yield* runJsonlTurn({
      name: "claude",
      bin: this.bin,
      args: claudeTurnArgs({
        input: turn.input,
        sessionId: turn.sessionId,
        isFirst: turn.isFirst,
        mcpConfigPath,
        systemPromptPath,
        contextDir: turn.contextDir,
      }),
      cwd: turn.cwd,
      env: this.opts.env,
      timeoutMs: this.opts.timeoutMs,
      signal: turn.signal,
      onLine: (line) => parseLine(line, this.log),
    });
  }

  async health(): Promise<Health> {
    const exec = (args: string[]) => run(this.bin, args, { env: this.opts.env, timeout: 15_000 });
    const [versionRun, authRun] = await Promise.allSettled([
      exec(["--version"]),
      exec(["auth", "status"]),
    ]);
    if (versionRun.status === "rejected") {
      const e = versionRun.reason as NodeJS.ErrnoException;
      const notFound = this.notFound(e);
      return {
        ok: false,
        harness: "claude",
        reason: notFound ? "not-found" : "failed",
        message: notFound ?? `claude --version failed: ${e.message}`,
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
          reason: "logged-out",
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
