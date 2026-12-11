import { describe, expect, it } from "vitest";
import { AgyStreamParser } from "./parse-agy.js";
import { isCliResultError } from "./result-error.js";

const line = (o: unknown) => JSON.stringify(o);

describe("AgyStreamParser", () => {
  it("extracts conversationId from init and streams agent_response deltas + final text", () => {
    const p = new AgyStreamParser(() => {});
    expect(p.parseLine(line({ event: "init", conversation_id: "conv-123" }))).toEqual({
      events: [],
      conversationId: "conv-123",
    });

    expect(
      p.parseLine(
        line({
          event: "step_update",
          step_update: {
            conversation_id: "conv-123",
            step_index: 1,
            state: "ACTIVE",
            step_type: "agent_response",
            text_delta: "Hello ",
          },
        }),
      ).events,
    ).toEqual([{ type: "text-delta", text: "Hello " }]);

    expect(
      p.parseLine(
        line({
          event: "step_update",
          step_update: {
            conversation_id: "conv-123",
            step_index: 1,
            state: "DONE",
            step_type: "agent_response",
            text_delta: "world",
          },
        }),
      ).events,
    ).toEqual([
      { type: "text-delta", text: "world" },
      { type: "text", text: "Hello world" },
    ]);
  });

  it("ignores zero-width-space-only replies", () => {
    const p = new AgyStreamParser(() => {});
    const res = p.parseLine(
      line({
        event: "step_update",
        step_update: {
          step_index: 7,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "\u200b\n",
        },
      }),
    );
    expect(res.events).toEqual([]);
  });

  it("parses UI MCP tools on DONE and drops invalid payloads", () => {
    const logs: string[] = [];
    const p = new AgyStreamParser((m) => logs.push(m));

    // ACTIVE is ignored for call_mcp_tool; only DONE emits after ui-mcp validates.
    expect(
      p.parseLine(
        line({
          event: "step_update",
          step_update: {
            step_index: 4,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "call_mcp_tool",
            tool_info: {
              parameters: {
                ServerName: "socrates-ui_ui",
                ToolName: "ask_question",
                Arguments: { id: "q1", kind: "open", prompt: "Why?" },
              },
            },
          },
        }),
      ).events,
    ).toEqual([]);

    expect(
      p.parseLine(
        line({
          event: "step_update",
          step_update: {
            step_index: 4,
            state: "DONE",
            step_type: "tool",
            tool_name: "call_mcp_tool",
            tool_info: {
              parameters: {
                ServerName: "socrates-ui_ui",
                ToolName: "ask_question",
                Arguments: { id: "q1", kind: "open", prompt: "Why?" },
              },
            },
          },
        }),
      ).events,
    ).toEqual([{ type: "question", question: { id: "q1", kind: "open", prompt: "Why?" } }]);

    // Invalid skill map is dropped and logged.
    expect(
      p.parseLine(
        line({
          event: "step_update",
          step_update: {
            step_index: 5,
            state: "DONE",
            step_type: "tool",
            tool_name: "call_mcp_tool",
            tool_info: {
              parameters: {
                ServerName: "socrates-ui_ui",
                ToolName: "update_skill_map",
                Arguments: { topic: "SQL", target: 4, skills: [] },
              },
            },
          },
        }),
      ).events,
    ).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it("emits tool-activity for normal tools and skips internal UI MCP schema reads", () => {
    const p = new AgyStreamParser(() => {});
    expect(
      p.parseLine(
        line({
          event: "step_update",
          step_update: {
            step_index: 2,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "read_file",
            tool_info: {
              parameters: {
                Path: "/Users/me/.gemini/antigravity-cli/mcp/socrates-ui_ui/ask_question.json",
              },
            },
          },
        }),
      ).events,
    ).toEqual([]);

    expect(
      p.parseLine(
        line({
          event: "step_update",
          step_update: {
            step_index: 3,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: { parameters: { CommandLine: "node -v" } },
          },
        }),
      ).events,
    ).toEqual([{ type: "tool-activity", tool: "run_command", summary: "node -v" }]);
  });

  it("maps result to turn-end or error and ignores garbage lines", () => {
    const logs: string[] = [];
    const p = new AgyStreamParser((m) => logs.push(m));
    expect(p.parseLine("not json at all").events).toEqual([]);
    expect(logs).toHaveLength(1);

    expect(
      p.parseLine(line({ event: "result", result: { status: "SUCCESS", response: "" } })).events,
    ).toMatchObject([{ type: "turn-end" }]);

    expect(
      p.parseLine(line({ event: "result", result: { status: "ERROR", error: "boom" } })).events,
    ).toEqual([{ type: "error", message: "boom" }]);
    expect(
      isCliResultError(
        p.parseLine(line({ event: "result", result: { status: "ERROR", error: "x" } })).events[0]!,
      ),
    ).toBe(true);

    expect(
      p.parseLine(
        line({
          event: "result",
          result: {
            status: "SUCCESS",
            response: "",
            denied_actions: [{ action: "command", display_name: "Bash" }],
          },
        }),
      ).events,
    ).toEqual([
      {
        type: "error",
        message: "agy stopped because permission was denied in headless mode (Bash)",
      },
    ]);
  });

  it("measures the turn's duration by wall clock, not agy's cumulative duration_seconds", () => {
    let now = 1_000;
    const p = new AgyStreamParser(
      () => {},
      undefined,
      () => now,
    );
    now = 3_500;
    expect(
      p.parseLine(line({ event: "result", result: { status: "SUCCESS", duration_seconds: 600 } }))
        .events,
    ).toEqual([{ type: "turn-end", durationMs: 2_500 }]);
  });

  it("emits result.response as text when no agent_response block emitted any", () => {
    const p = new AgyStreamParser(
      () => {},
      undefined,
      () => 0,
    );
    expect(
      p.parseLine(
        line({ event: "result", result: { status: "SUCCESS", response: "Here is my answer." } }),
      ).events,
    ).toEqual([
      { type: "text", text: "Here is my answer." },
      { type: "turn-end", durationMs: 0 },
    ]);
  });

  it("does not repeat result.response when an agent_response already emitted text", () => {
    const p = new AgyStreamParser(
      () => {},
      undefined,
      () => 0,
    );
    p.parseLine(
      line({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "Hi",
        },
      }),
    );
    expect(
      p.parseLine(line({ event: "result", result: { status: "SUCCESS", response: "Hi" } })).events,
    ).toEqual([{ type: "turn-end", durationMs: 0 }]);
  });
});
