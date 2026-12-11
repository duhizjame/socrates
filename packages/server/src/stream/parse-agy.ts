import { UI_TOOLS, type TutorEvent, type UiToolInput, type UiToolName } from "@socrates/protocol";
import { cliResultError } from "./result-error.js";

type Log = (message: string) => void;

const AGY_UI_SERVER = "socrates-ui_ui";
const SUMMARY_MAX = 200;

/** Preferred parameter keys for summarising non-UI agy tool calls. */
const SUMMARY_KEYS = [
  "CommandLine",
  "Path",
  "AbsolutePath",
  "TargetFile",
  "Query",
  "query",
  "Url",
  "DirectoryPath",
  "SearchDirectory",
];

interface AgyToolInfo {
  name?: string;
  parameters?: Record<string, unknown>;
  output?: unknown;
  error?: { type?: string; message?: string };
}

interface AgyStepUpdate {
  conversation_id?: string;
  step_index?: number;
  state?: string;
  step_type?: string;
  text_delta?: string;
  tool_name?: string;
  tool_info?: AgyToolInfo;
}

interface AgyDeniedAction {
  action?: string;
  display_name?: string;
}

interface AgyResult {
  conversation_id?: string;
  status?: string;
  response?: string;
  /** Cumulative over the conversation; the parser times each turn itself. */
  duration_seconds?: number;
  error?: string;
  denied_actions?: AgyDeniedAction[];
}

interface AgyRecord {
  event?: string;
  conversation_id?: string;
  step_update?: AgyStepUpdate;
  result?: AgyResult;
}

export interface AgyParseOutput {
  events: TutorEvent[];
  conversationId?: string;
}

const isUiToolName = (name: string): name is UiToolName => Object.hasOwn(UI_TOOLS, name);

const UI_EVENT: { [K in UiToolName]: (input: UiToolInput<K>) => TutorEvent } = {
  update_skill_map: (map) => ({ type: "skill-map", map }),
  show_lesson: (lesson) => ({ type: "lesson", lesson }),
  ask_question: (question) => ({ type: "question", question }),
};

/** Strips whitespace and zero-width spaces the model sometimes emits for an "empty" reply. */
const hasVisibleText = (text: string): boolean =>
  text.replace(/(?:\s|\u200b|\u200c|\u200d|\ufeff)+/g, "").length > 0;

/**
 * Stateful per-turn parser for `agy -p --output-format stream-json`.
 * Tracks text deltas per `step_index` so each completed `agent_response` emits one `text`
 * event, and extracts the agy `conversation_id` for resuming future turns.
 */
export class AgyStreamParser {
  private readonly pendingText = new Map<number, string>();
  private readonly startedAt: number;
  /** Whether an `agent_response` block has emitted visible text this turn. */
  private emittedText = false;

  /** Create one parser per turn: it times the turn from its construction (`now`, ms). */
  constructor(
    private readonly log: Log = console.warn,
    /** The untruncated input of a UI call agy reported with `streamed` args. */
    private readonly resolveUiToolInput?: (name: UiToolName, streamed: unknown) => unknown,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  parseLine(line: string): AgyParseOutput {
    if (!line.trim()) return { events: [] };
    let record: AgyRecord;
    try {
      record = JSON.parse(line) as AgyRecord;
    } catch {
      this.log(`agy stream: ignoring unparseable line: ${line.slice(0, 120)}`);
      return { events: [] };
    }

    const conversationId =
      record.conversation_id ??
      record.step_update?.conversation_id ??
      record.result?.conversation_id;

    switch (record.event) {
      case "init":
        return { events: [], conversationId };
      case "step_update":
        return {
          events: record.step_update ? this.handleStep(record.step_update) : [],
          conversationId,
        };
      case "result":
        return {
          events: record.result ? this.handleResult(record.result) : [],
          conversationId,
        };
      default:
        return { events: [], conversationId };
    }
  }

  private handleStep(step: AgyStepUpdate): TutorEvent[] {
    if (step.step_type === "agent_response") {
      const idx = step.step_index ?? -1;
      const events: TutorEvent[] = [];
      if (step.text_delta) {
        const next = (this.pendingText.get(idx) ?? "") + step.text_delta;
        this.pendingText.set(idx, next);
        if (hasVisibleText(step.text_delta)) {
          events.push({ type: "text-delta", text: step.text_delta });
        }
      }
      if (step.state === "DONE") {
        const full = this.pendingText.get(idx) ?? "";
        this.pendingText.delete(idx);
        if (hasVisibleText(full)) {
          this.emittedText = true;
          events.push({ type: "text", text: full });
        }
      }
      return events;
    }

    if (step.step_type === "tool") {
      const toolName = step.tool_name ?? step.tool_info?.name;
      if (!toolName) return [];
      const params = step.tool_info?.parameters ?? {};

      if (toolName === "call_mcp_tool") {
        if (step.state !== "DONE") return [];
        const serverName = typeof params.ServerName === "string" ? params.ServerName : "";
        const mcpTool = typeof params.ToolName === "string" ? params.ToolName : "";
        if (serverName === AGY_UI_SERVER && isUiToolName(mcpTool)) {
          const input = this.resolveUiToolInput
            ? this.resolveUiToolInput(mcpTool, params.Arguments)
            : params.Arguments;
          return this.uiToolEvent(mcpTool, input);
        }
        return [
          {
            type: "tool-activity",
            tool: serverName && mcpTool ? `${serverName}/${mcpTool}` : "call_mcp_tool",
            summary: summarise(params.Arguments),
          },
        ];
      }

      if (step.state !== "ACTIVE") return [];
      // Skip agy's internal schema lookup of our own UI MCP tools.
      if (
        (toolName === "read_file" || toolName === "view_file") &&
        typeof params.Path === "string" &&
        params.Path.includes(`/mcp/${AGY_UI_SERVER}/`)
      ) {
        return [];
      }
      return [{ type: "tool-activity", tool: toolName, summary: summarise(params) }];
    }

    return [];
  }

  private handleResult(res: AgyResult): TutorEvent[] {
    if (res.status && res.status !== "SUCCESS") {
      return [cliResultError(res.error ?? `agy finished with status ${res.status}`)];
    }
    if (res.denied_actions?.length && !hasVisibleText(res.response ?? "")) {
      const names = res.denied_actions
        .map((a) => a.display_name ?? a.action)
        .filter(Boolean)
        .join(", ");
      return [
        cliResultError(
          `agy stopped because permission was denied in headless mode (${names || "unknown"})`,
        ),
      ];
    }
    // The final reply may only arrive here, e.g. when no agent_response step reached DONE.
    const events: TutorEvent[] =
      !this.emittedText && res.response && hasVisibleText(res.response)
        ? [{ type: "text", text: res.response }]
        : [];
    // agy's duration_seconds covers the whole conversation, not this turn.
    events.push({ type: "turn-end", durationMs: Math.max(0, this.now() - this.startedAt) });
    return events;
  }

  private uiToolEvent(name: UiToolName, input: unknown): TutorEvent[] {
    const parsed = UI_TOOLS[name].safeParse(input);
    if (!parsed.success) {
      this.log(`agy stream: dropping invalid ${name} input: ${parsed.error.message}`);
      return [];
    }
    return [(UI_EVENT[name] as (v: unknown) => TutorEvent)(parsed.data)];
  }
}

function summarise(input: unknown): string {
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    for (const key of SUMMARY_KEYS) {
      const value = rec[key];
      if (typeof value === "string" && value) return clip(value);
    }
  }
  const json = JSON.stringify(input ?? "");
  return json === "{}" || json === '""' ? "" : clip(json);
}

const clip = (s: string) => (s.length <= SUMMARY_MAX ? s : `${s.slice(0, SUMMARY_MAX - 1)}…`);
