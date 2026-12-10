#!/usr/bin/env node
// Stand-in for the `agy` CLI in adapter tests. Behaviour comes from env vars:
//   FAKE_AGY_MODE      ok | fail | hang | error-result | silent (default ok)
//   FAKE_AGY_CONV_ID   conversation id emitted in init/result (default agy-conv-1)
//   FAKE_AGY_ARGV      if set, argv and cwd are written there as JSON
//   FAKE_AGY_LOGGED_IN "false" to fail `agy models`
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const env = process.env;

if (args[0] === "--version") {
  console.log("1.5.28");
  process.exit(0);
}
if (args[0] === "models") {
  if (env.FAKE_AGY_LOGGED_IN === "false") {
    console.error("not logged in");
    process.exit(1);
  }
  console.log("gemini-4-neon-medium\tGemini 4 Neon (Medium)");
  process.exit(0);
}
if (env.FAKE_AGY_ARGV) {
  writeFileSync(env.FAKE_AGY_ARGV, JSON.stringify({ args, cwd: process.cwd() }));
}

const convId = env.FAKE_AGY_CONV_ID ?? "agy-conv-1";
const line = (o) => process.stdout.write(JSON.stringify(o) + "\n");

switch (env.FAKE_AGY_MODE ?? "ok") {
  case "ok":
    line({ event: "init", conversation_id: convId, init: { cwd: process.cwd(), tools: [] } });
    line({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "Let's start.",
      },
    });
    line({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "call_mcp_tool",
        tool_info: {
          name: "call_mcp_tool",
          parameters: {
            ServerName: "socrates-ui_ui",
            ToolName: "ask_question",
            Arguments: { id: "q1", kind: "open", prompt: "What do you know?" },
          },
          output: "ok",
        },
      },
    });
    line({
      event: "result",
      result: { conversation_id: convId, status: "SUCCESS", duration_seconds: 1.25 },
    });
    break;
  case "truncated-lesson": {
    const fullHtml = `<div>${"A".repeat(1200)}</div>`;
    const truncatedHtml = `${fullHtml.slice(0, 512)}…`;
    line({ event: "init", conversation_id: convId, init: { cwd: process.cwd(), tools: [] } });
    // Simulate ui-mcp writing the full payload before agy emits the truncated step_update.
    appendFileSync(
      join(process.cwd(), ".socrates-ui-events.jsonl"),
      `${JSON.stringify({ tool: "show_lesson", input: { title: "Big Lesson", html: fullHtml } })}\n`,
    );
    line({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: "DONE",
        step_type: "tool",
        tool_name: "call_mcp_tool",
        tool_info: {
          name: "call_mcp_tool",
          parameters: {
            ServerName: "socrates-ui_ui",
            ToolName: "show_lesson",
            Arguments: { title: "Big Lesson", html: truncatedHtml },
          },
          output: "ok",
        },
      },
    });
    line({
      event: "result",
      result: { conversation_id: convId, status: "SUCCESS", duration_seconds: 0.5 },
    });
    break;
  }
  case "fail":
    line({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "partial",
      },
    });
    for (let i = 1; i <= 30; i++) process.stderr.write(`stderr line ${i}\n`);
    process.exitCode = 3;
    break;
  case "error-result":
    line({
      event: "result",
      result: { conversation_id: convId, status: "ERROR", error: "quota exceeded" },
    });
    process.exitCode = 1;
    break;
  case "silent":
    break;
  case "hang":
    line({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "thinking…",
      },
    });
    setInterval(() => {}, 1000);
    break;
}
