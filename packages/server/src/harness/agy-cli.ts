import { execFile, spawn } from "node:child_process";
import { mkdir, open, readFile, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type { Health, TutorEvent } from "@socrates/protocol";
import { uiMcpConfig } from "@socrates/ui-mcp/config";
import { AgyStreamParser } from "../stream/parse-agy.js";
import { CANCELLED, type HarnessAdapter, type TurnOptions, tutorDirFor } from "./adapter.js";
import { AGY_UI_MCP_SERVER, AGY_UI_PLUGIN_NAME, agyTurnArgs } from "./agy-args.js";
import { renderUiProtocol } from "./ui-protocol.js";

const run = promisify(execFile);
const STDERR_TAIL_LINES = 20;
const KILL_GRACE_MS = 5_000;
/** In the turn's state dir. */
const CONVERSATION_FILE = "agy-conversation";
const UI_EVENT_LOG_FILE = "agy-ui-events.jsonl";
/** Where sessions stored before the state dir kept them: in the tutor's work dir. */
const LEGACY_CONVERSATION_FILE = ".socrates-agy-conversation";
const LEGACY_UI_EVENT_LOG_FILE = ".socrates-ui-events.jsonl";

const AGY_PROTOCOL_PREAMBLE = `<!-- Socrates Antigravity adapter note -->
In Antigravity, the Socrates UI tools (\`update_skill_map\`, \`show_lesson\`, \`ask_question\`,
\`create_tutor_file\`) are exposed on the \`${AGY_UI_MCP_SERVER}\` MCP server and called via
\`call_mcp_tool\` with \`ServerName: "${AGY_UI_MCP_SERVER}"\` and \`ToolName\` set to one of
those names.

`;

export interface AgyCliOptions {
  /** Executable to run; default `agy` from PATH. */
  bin?: string;
  /** The `prompt/ui-protocol.md` template, rendered with agy's tool names. */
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
    const eventLogPath = join(turn.stateDir, UI_EVENT_LOG_FILE);
    await mkdir(turn.stateDir, { recursive: true });
    await moveLegacyState(turn);
    await Promise.all([this.stagePlugin(turn, eventLogPath), writeFile(eventLogPath, "")]);
    const conversationId = turn.isFirst ? undefined : await readConversationId(turn.stateDir);
    const eventLog = new UiEventLogReader(eventLogPath);
    // Created before the spawn: it times the turn.
    const parser = new AgyStreamParser(this.log, (name, streamed) => eventLog.take(name, streamed));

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

    let savedConversationId = conversationId;
    let terminal: "turn-end" | "error" | undefined;
    try {
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        // ui-mcp logs a call before agy reports it: catch up before parsing the report.
        if (line.includes('"call_mcp_tool"')) await eventLog.refresh();
        const parsed = parser.parseLine(line);
        if (parsed.conversationId && parsed.conversationId !== savedConversationId) {
          savedConversationId = parsed.conversationId;
          await writeConversationId(turn.stateDir, savedConversationId);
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
      await eventLog.close();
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
    const protocol = await renderUiProtocol(this.opts.systemPromptPath, "agy");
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

async function readConversationId(stateDir: string): Promise<string | undefined> {
  try {
    const id = (await readFile(join(stateDir, CONVERSATION_FILE), "utf8")).trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}

async function writeConversationId(stateDir: string, id: string): Promise<void> {
  await writeFile(join(stateDir, CONVERSATION_FILE), `${id}\n`);
}

/**
 * Sessions stored before the state dir kept agy's conversation id and event log in the
 * work dir, where the tutor could see them: move the id over and drop the stale log.
 */
async function moveLegacyState(turn: TurnOptions): Promise<void> {
  try {
    await rename(join(turn.cwd, LEGACY_CONVERSATION_FILE), join(turn.stateDir, CONVERSATION_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await rm(join(turn.cwd, LEGACY_UI_EVENT_LOG_FILE), { force: true });
}

/** One UI tool call as ui-mcp logged it (`valid` is absent in logs older than that field). */
interface LoggedCall {
  tool: string;
  input: unknown;
}

/**
 * Reads the full, untruncated UI tool payloads that `ui-mcp --event-log` appends.
 * `agy -p --output-format stream-json` truncates `tool_info.parameters` strings at 512
 * chars, which cuts off HTML lessons and long prompts. ui-mcp logs every UI call, refused
 * ones included, so a refused call and its retry each find their own payload; a call is
 * paired with the oldest logged one its truncated arguments agree with, so a call agy
 * never forwarded cannot shift the pairing either.
 */
class UiEventLogReader {
  private file?: FileHandle;
  private offset = 0;
  /** Keeps a UTF-8 character split across reads whole. */
  private readonly decoder = new StringDecoder("utf8");
  /** Text after the last newline read so far: a line ui-mcp is still writing. */
  private partial = "";
  private readonly pending: LoggedCall[] = [];

  constructor(private readonly path: string) {}

  /** The logged input of the call agy reported with `streamed` args, else `streamed`. */
  take(tool: string, streamed: unknown): unknown {
    const idx = this.pending.findIndex((c) => c.tool === tool && agrees(streamed, c.input));
    return idx === -1 ? streamed : this.pending.splice(idx, 1)[0]!.input;
  }

  /** Reads lines appended since the last call. */
  async refresh(): Promise<void> {
    try {
      this.file ??= await open(this.path, "r");
    } catch {
      return;
    }
    const chunk = Buffer.alloc(64 * 1024);
    let text = "";
    for (;;) {
      const { bytesRead } = await this.file.read(chunk, 0, chunk.length, this.offset);
      if (bytesRead === 0) break;
      this.offset += bytesRead;
      text += this.decoder.write(chunk.subarray(0, bytesRead));
    }
    const lines = (this.partial + text).split("\n");
    this.partial = lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { tool?: unknown; input?: unknown };
        if (typeof entry.tool === "string")
          this.pending.push({ tool: entry.tool, input: entry.input });
      } catch {
        /* ignore malformed line */
      }
    }
  }

  async close(): Promise<void> {
    await this.file?.close();
    this.file = undefined;
  }
}

const TRUNCATION_MARK = "…";

/**
 * Whether agy's report of a call's arguments (strings cut at 512 chars and marked `…`) can
 * be a truncation of the logged `full` arguments: same keys, same scalars, strings equal or
 * a prefix. A report that is a JSON string is compared with the serialised arguments.
 */
function agrees(streamed: unknown, full: unknown): boolean {
  if (streamed === undefined || streamed === null) return true;
  if (typeof streamed === "string") {
    const target = typeof full === "string" ? full : JSON.stringify(full);
    if (target === streamed) return true;
    return streamed.endsWith(TRUNCATION_MARK) && target.startsWith(streamed.slice(0, -1));
  }
  if (typeof streamed !== "object") return streamed === full;
  if (typeof full !== "object" || full === null) return false;
  if (Array.isArray(streamed) !== Array.isArray(full)) return false;
  const a = streamed as Record<string, unknown>;
  const b = full as Record<string, unknown>;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && agrees(a[k], b[k]))
  );
}
