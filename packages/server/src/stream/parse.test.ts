import { readFileSync } from "node:fs";
import type { TutorEvent } from "@socrates/protocol";
import { describe, expect, it, vi } from "vitest";
import { parseLine } from "./parse.js";
import { isCliResultError } from "./result-error.js";

const FIXTURES = new URL("../../../../fixtures/", import.meta.url);

function parseFixture(name: string): TutorEvent[] {
  return readFileSync(new URL(`${name}.jsonl`, FIXTURES), "utf8")
    .split("\n")
    .flatMap((line) => parseLine(line));
}

const nonDelta = (events: TutorEvent[]) => events.filter((e) => e.type !== "text-delta");
const deltaText = (events: TutorEvent[]) =>
  events.map((e) => (e.type === "text-delta" ? e.text : "")).join("");
const fullText = (events: TutorEvent[]) =>
  events.map((e) => (e.type === "text" ? e.text : "")).join("");

describe("parseLine on recorded turns", () => {
  it("first diagnostic turn: skill activity, question, trailing text, turn end", () => {
    const events = parseFixture("diagnostic-first-turn");
    expect(nonDelta(events).map((e) => e.type)).toEqual([
      "tool-activity",
      "question",
      "text",
      "turn-end",
    ]);
    expect(events[0]).toEqual({
      type: "tool-activity",
      tool: "Skill",
      summary: "socratic-tutor",
    });
    const question = events.find((e) => e.type === "question");
    expect(question).toMatchObject({ question: { id: "diag-1", kind: "predict" } });
  });

  it("diagnostic complete: text, skill map, question, trailing text", () => {
    const events = parseFixture("diagnostic-complete-skill-map");
    expect(nonDelta(events).map((e) => e.type)).toEqual([
      "text",
      "skill-map",
      "question",
      "text",
      "turn-end",
    ]);
    const map = events.find((e) => e.type === "skill-map");
    expect(map?.type === "skill-map" && map.map.skills.some((s) => s.focus)).toBe(true);
    const end = events.at(-1);
    expect(end).toMatchObject({ type: "turn-end" });
    expect(end?.type === "turn-end" && end.costUsd! > 0 && end.durationMs! > 0).toBe(true);
  });

  it("text deltas add up to the completed text blocks", () => {
    for (const name of ["diagnostic-first-turn", "diagnostic-complete-skill-map", "answer-plain"]) {
      const events = parseFixture(name);
      expect(deltaText(events)).toBe(fullText(events));
    }
  });

  it("keeps both calls when the tutor asks the same question twice", () => {
    const questions = parseFixture("answer-duplicate-question").filter(
      (e) => e.type === "question",
    );
    expect(questions).toHaveLength(2);
  });
});

describe("parseLine edge cases", () => {
  const log = () => vi.fn<(message: string) => void>();

  it("ignores blank and garbage lines, logging garbage", () => {
    const warn = log();
    expect(parseLine("", warn)).toEqual([]);
    expect(parseLine("not json {", warn)).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("drops a UI tool call with invalid input and logs it", () => {
    const warn = log();
    const line = JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_use",
            name: "mcp__ui__update_skill_map",
            input: { topic: "x", target: 4, skills: [{ id: "a", name: "A", level: 9 }] },
          },
        ],
      },
    });
    expect(parseLine(line, warn)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("update_skill_map"));
  });

  it("summarises other tools as tool-activity", () => {
    const line = JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        content: [
          { type: "tool_use", name: "Bash", input: { command: "duckdb -c 'select 1'" } },
          { type: "tool_use", name: "Write", input: { file_path: "q.sql", content: "..." } },
          { type: "tool_use", name: "Mystery", input: { a: 1 } },
        ],
      },
    });
    expect(parseLine(line)).toEqual([
      { type: "tool-activity", tool: "Bash", summary: "duckdb -c 'select 1'" },
      { type: "tool-activity", tool: "Write", summary: "q.sql" },
      { type: "tool-activity", tool: "Mystery", summary: '{"a":1}' },
    ]);
  });

  it("ignores events from subagents", () => {
    const line = JSON.stringify({
      type: "stream_event",
      parent_tool_use_id: "toolu_1",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
    });
    expect(parseLine(line)).toEqual([]);
  });

  it("turns an error result into an error event", () => {
    const line = JSON.stringify({
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      duration_ms: 5,
    });
    expect(parseLine(line)).toEqual([{ type: "error", message: "error_max_turns" }]);
  });

  it("reports an error result by its result text, never by its subtype", () => {
    const events = parseFixture("error-usage-limit");
    const error = events.at(-1);
    expect(error).toEqual({
      type: "error",
      message: "You've hit your 5-hour limit · resets 12am (Europe/Belgrade)",
    });
    expect(JSON.stringify(error)).not.toContain("success");
    expect(error && isCliResultError(error)).toBe(true);
  });

  it("keeps a non-success subtype as the detail of an error result", () => {
    const line = JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "API overloaded",
    });
    expect(parseLine(line)).toEqual([
      { type: "error", message: "API overloaded", detail: "error_during_execution" },
    ]);
  });

  it("falls back to the errors list when an error result has no text", () => {
    const line = JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["No conversation found with session ID: abc"],
    });
    expect(parseLine(line)).toEqual([
      {
        type: "error",
        message: "No conversation found with session ID: abc",
        detail: "error_during_execution",
      },
    ]);
  });
});
