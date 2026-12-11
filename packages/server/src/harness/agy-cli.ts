import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { Health, TutorEvent } from "@socrates/protocol";
import { uiMcpConfig } from "@socrates/ui-mcp/config";
import { AgyStreamParser } from "../stream/parse-agy.js";
import { CANCELLED, type HarnessAdapter, type TurnOptions, tutorDirFor } from "./adapter.js";
import { AGY_UI_MCP_SERVER, AGY_UI_PLUGIN_NAME, agyTurnArgs } from "./agy-args.js";

const run = promisify(execFile);
const STDERR_TAIL_LINES = 20;
const KILL_GRACE_MS = 5_000;
const CONVERSATION_FILE = ".socrates-agy-conversation";
const UI_EVENT_LOG_FILE = ".socrates-ui-events.jsonl";

const AGY_PROTOCOL_PREAMBLE = `<!-- Socrates Antigravity adapter note -->
In Antigravity, the Socrates UI tools (\`update_skill_map\`, \`show_lesson\`, \`ask_question\`,
\`create_tutor_file\`) are exposed on the \`${AGY_UI_MCP_SERVER}\` MCP server and called via
\`call_mcp_tool\` with \`ServerName: "${AGY_UI_MCP_SERVER}"\` and \`ToolName\` set to one of
those names.

`;

export interface AgyCliOptions {
  /** Executable to run; default `agy` from PATH. */
  bin?: string;
  systemPromptPath: string;
  timeoutMs: number;
  model?: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

type ExitInfo = { code: number | null; error?: NodeJS.ErrnoException };

/** Runs one `agy -p` process per turn and maps its stream-json output to TutorEvents. */
export class AgyCliAdapter implements HarnessAdapter {
  private readonly bin: string;
  private readonly log: (message: string) => void;

  constructor(private readonly opts: AgyCliOptions) {
    this.bin = opts.bin ?? "agy";
    this.log = opts.log ?? console.warn;
  }

  async *runTurn(turn: TurnOptions): AsyncGenerator<TutorEvent> {
    const eventLogPath = join(turn.cwd, UI_EVENT_LOG_FILE);
    await this.stagePlugin(turn, eventLogPath);
    await writeFile(eventLogPath, "");
    const conversationId = turn.isFirst ? undefined : await readConversationId(turn.cwd);

    const child = spawn(
      this.bin,
      agyTurnArgs({
        input: turn.input,
        conversationId,
        contextDir: turn.contextDir,
        model: this.opts.model,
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

    const eventLog = new UiEventLogReader(eventLogPath);
    const parser = new AgyStreamParser(
      this.log,
      (name, fallback) => eventLog.take(name) ?? fallback,
    );
    let savedConversationId = conversationId;
    let terminal: "turn-end" | "error" | undefined;
    try {
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        const parsed = parser.parseLine(line);
        if (parsed.conversationId && parsed.conversationId !== savedConversationId) {
          savedConversationId = parsed.conversationId;
          await writeConversationId(turn.cwd, savedConversationId);
        }
        for (const event of parsed.events) {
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
          message: `agy exited with code ${code}`,
          detail: stderrTail.join("\n"),
        };
      } else if (code === 0 && !terminal) {
        yield { type: "error", message: "agy exited without a result" };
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
    const [versionRun, modelsRun] = await Promise.allSettled([
      exec(["--version"]),
      exec(["models"]),
    ]);
    if (versionRun.status === "rejected") {
      const e = versionRun.reason as NodeJS.ErrnoException;
      return {
        ok: false,
        harness: "agy",
        message: this.notFound(e) ?? `agy --version failed: ${e.message}`,
      };
    }
    const version = versionRun.value.stdout.trim().split(/\s+/)[0];
    if (modelsRun.status === "rejected") {
      return {
        ok: false,
        harness: "agy",
        version,
        message: "The agy CLI is not logged in. Run `agy login` on the host and restart.",
      };
    }
    return { ok: true, harness: "agy", version };
  }

  /**
   * Stages the local Antigravity workspace plugin (`<cwd>/.agents/plugins/socrates-ui/`)
   * exposing `ui-mcp` (with this turn's tutor dir) and the Socrates UI protocol rules.
   */
  private async stagePlugin(turn: TurnOptions, eventLogPath: string): Promise<void> {
    const pluginDir = join(turn.cwd, ".agents", "plugins", AGY_UI_PLUGIN_NAME);
    const rulesDir = join(pluginDir, "rules");
    await mkdir(rulesDir, { recursive: true });
    const protocol = await readFile(this.opts.systemPromptPath, "utf8");
    await Promise.all([
      writeFile(
        join(pluginDir, "plugin.json"),
        JSON.stringify({ name: AGY_UI_PLUGIN_NAME }, null, 2),
      ),
      writeFile(
        join(pluginDir, "mcp_config.json"),
        JSON.stringify(uiMcpConfig({ eventLogPath, tutorDir: tutorDirFor(turn) }), null, 2),
      ),
      writeFile(join(rulesDir, "AGENTS.md"), AGY_PROTOCOL_PREAMBLE + protocol),
    ]);
  }

  private notFound(error: NodeJS.ErrnoException): string | undefined {
    return error.code === "ENOENT" ? `agy CLI not found: ${this.bin}` : undefined;
  }
}

async function readConversationId(cwd: string): Promise<string | undefined> {
  try {
    const id = (await readFile(join(cwd, CONVERSATION_FILE), "utf8")).trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}

async function writeConversationId(cwd: string, id: string): Promise<void> {
  await writeFile(join(cwd, CONVERSATION_FILE), `${id}\n`);
}

/**
 * Reads full, untruncated UI tool payloads appended by `ui-mcp --event-log`.
 * `agy -p --output-format stream-json` truncates `tool_info.parameters` strings at 512 chars,
 * which cuts off HTML lessons and long prompts unless recovered from the MCP event log.
 */
class UiEventLogReader {
  private linesRead = 0;
  private readonly pending: { tool: string; input: unknown }[] = [];

  constructor(private readonly path: string) {}

  take(tool: string): unknown | undefined {
    this.refresh();
    const idx = this.pending.findIndex((e) => e.tool === tool);
    if (idx === -1) return undefined;
    return this.pending.splice(idx, 1)[0]!.input;
  }

  private refresh(): void {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch {
      return;
    }
    const lines = raw.split("\n");
    // Only consume complete newline-terminated lines.
    const complete = lines.length - 1;
    while (this.linesRead < complete) {
      const line = lines[this.linesRead++]!;
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { tool?: unknown; input?: unknown };
        if (typeof entry.tool === "string") {
          this.pending.push({ tool: entry.tool, input: entry.input });
        }
      } catch {
        /* ignore malformed line */
      }
    }
  }
}
