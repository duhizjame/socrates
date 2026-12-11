import {
  UI_TOOL_PREFIX,
  UI_TOOLS,
  type TutorEvent,
  type UiToolInput,
  type UiToolName,
} from "@socrates/protocol";
import { cliResultError } from "./result-error.js";

type Log = (message: string) => void;

interface ContentBlock {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
}

/** The subset of a `claude -p --output-format stream-json` record the parser reads. */
interface StreamRecord {
  type?: string;
  subtype?: string;
  parent_tool_use_id?: string | null;
  event?: { type?: string; delta?: { type?: string; text?: string } };
  message?: { content?: ContentBlock[] };
  is_error?: boolean;
  result?: unknown;
  errors?: unknown;
  total_cost_usd?: number;
  duration_ms?: number;
}

/** Which field of a built-in tool's input best summarises the call. */
const SUMMARY_FIELD: Record<string, string> = {
  Bash: "command",
  Read: "file_path",
  Write: "file_path",
  Edit: "file_path",
  WebSearch: "query",
  WebFetch: "url",
  Skill: "skill",
};
const SUMMARY_MAX = 200;

/**
 * One stream-json line → zero or more TutorEvents (spec §3 "stream parser"). Pure apart
 * from `log`, which reports lines or tool inputs that had to be dropped.
 */
export function parseLine(line: string, log: Log = console.warn): TutorEvent[] {
  if (!line.trim()) return [];
  let record: StreamRecord;
  try {
    record = JSON.parse(line) as StreamRecord;
  } catch {
    log(`stream: ignoring unparseable line: ${line.slice(0, 120)}`);
    return [];
  }
  // Subagent traffic is not part of the tutor's conversation with the learner.
  if (record.parent_tool_use_id) return [];

  switch (record.type) {
    case "stream_event": {
      const delta = record.event?.delta;
      return delta?.type === "text_delta" && delta.text
        ? [{ type: "text-delta", text: delta.text }]
        : [];
    }
    case "assistant":
      return (record.message?.content ?? []).flatMap((block) => blockEvents(block, log));
    case "result":
      if (record.is_error) return [resultError(record)];
      return [{ type: "turn-end", costUsd: record.total_cost_usd, durationMs: record.duration_ms }];
    default:
      return [];
  }
}

/**
 * An error result says what went wrong in `result` (e.g. "You've hit your 5-hour limit"),
 * or else in `errors`; `subtype` can be a misleading "success" and is kept only as detail.
 */
function resultError(record: StreamRecord): TutorEvent {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const errors = Array.isArray(record.errors) ? record.errors.map(text).filter(Boolean) : [];
  const subtype = record.subtype && record.subtype !== "success" ? record.subtype : undefined;
  const message = text(record.result) || errors.join("\n");
  return message ? cliResultError(message, subtype) : cliResultError(subtype ?? "error");
}

function blockEvents(block: ContentBlock, log: Log): TutorEvent[] {
  if (block.type === "text") return block.text ? [{ type: "text", text: block.text }] : [];
  if (block.type !== "tool_use" || !block.name) return [];

  if (block.name.startsWith(UI_TOOL_PREFIX)) {
    const name = block.name.slice(UI_TOOL_PREFIX.length);
    if (isUiToolName(name)) return uiToolEvent(name, block.input, log);
  }
  return [{ type: "tool-activity", tool: block.name, summary: summarise(block.name, block.input) }];
}

const isUiToolName = (name: string): name is UiToolName => Object.hasOwn(UI_TOOLS, name);

/** Wraps a validated UI tool input in its TutorEvent. */
const UI_EVENT: { [K in UiToolName]: (input: UiToolInput<K>) => TutorEvent } = {
  update_skill_map: (map) => ({ type: "skill-map", map }),
  show_lesson: (lesson) => ({ type: "lesson", lesson }),
  ask_question: (question) => ({ type: "question", question }),
};

function uiToolEvent(name: UiToolName, input: unknown, log: Log): TutorEvent[] {
  const parsed = UI_TOOLS[name].safeParse(input);
  if (!parsed.success) {
    log(`stream: dropping invalid ${name} input: ${parsed.error.message}`);
    return [];
  }
  return [(UI_EVENT[name] as (input: unknown) => TutorEvent)(parsed.data)];
}

function summarise(tool: string, input: unknown): string {
  const field = SUMMARY_FIELD[tool];
  const value =
    field && input && typeof input === "object" ? (input as Record<string, unknown>)[field] : null;
  const text = typeof value === "string" ? value : JSON.stringify(input ?? {});
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text;
}
