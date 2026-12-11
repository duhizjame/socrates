#!/usr/bin/env node
// Stand-in for the `agy` CLI (`--input-format stream-json --output-format stream-json`)
// in adapter tests. Behaviour comes from env vars:
//   FAKE_AGY_MODE      ok | fail | hang | error-result | silent | truncated-lesson
//                      | retry-lesson | retry-lesson-unlogged (default ok)
//   FAKE_AGY_CONV_ID   conversation id emitted in init/result (default agy-conv-1)
//   FAKE_AGY_ARGV      if set, { args, cwd, pid } is written there as JSON on each spawn
//   FAKE_AGY_SPAWNS    if set, each spawn appends its pid + "\n"
//   FAKE_AGY_STDIN     if set, each received stdin line is appended + "\n"
//   FAKE_AGY_LOGGED_IN "false" to fail `agy models`
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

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
  writeFileSync(env.FAKE_AGY_ARGV, JSON.stringify({ args, cwd: process.cwd(), pid: process.pid }));
}
if (env.FAKE_AGY_SPAWNS) {
  appendFileSync(env.FAKE_AGY_SPAWNS, `${process.pid}\n`);
}

const convId = env.FAKE_AGY_CONV_ID ?? "agy-conv-1";
const line = (o) => process.stdout.write(JSON.stringify(o) + "\n");

/** What ui-mcp would append to its --event-log (path from the staged plugin config). */
const logUiCall = (call) => {
  const config = JSON.parse(
    readFileSync(join(process.cwd(), ".agents/plugins/socrates-ui/mcp_config.json"), "utf8"),
  );
  const mcpArgs = config.mcpServers.ui.args;
  appendFileSync(mcpArgs[mcpArgs.indexOf("--event-log") + 1], `${JSON.stringify(call)}\n`);
};

/** A DONE call_mcp_tool step for a UI tool, with agy's 512-char truncation of strings. */
const uiStep = (stepIndex, toolName, toolArgs, error) => {
  const truncate = (v) => (typeof v === "string" && v.length > 512 ? `${v.slice(0, 512)}…` : v);
  line({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: stepIndex,
      state: "DONE",
      step_type: "tool",
      tool_name: "call_mcp_tool",
      tool_info: {
        name: "call_mcp_tool",
        parameters: {
          ServerName: "socrates-ui_ui",
          ToolName: toolName,
          Arguments: Object.fromEntries(
            Object.entries(toolArgs).map(([k, v]) => [k, truncate(v)]),
          ),
        },
        ...(error ? { error: { type: "tool_error", message: error } } : { output: "ok" }),
      },
    },
  });
};

const mode = env.FAKE_AGY_MODE ?? "ok";
let turnIndex = 0;

if (mode === "ok" || mode === "truncated-lesson" || mode === "retry-lesson" || mode === "retry-lesson-unlogged") {
  line({ event: "init", conversation_id: convId, init: { cwd: process.cwd(), tools: [] } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (raw) => {
  if (!raw.trim()) return;
  if (env.FAKE_AGY_STDIN) appendFileSync(env.FAKE_AGY_STDIN, `${raw}\n`);
  turnIndex++;

  switch (mode) {
    case "ok":
      line({
        event: "step_update",
        step_update: {
          conversation_id: convId,
          step_index: turnIndex * 10 + 1,
          state: "DONE",
          step_type: "agent_response",
          text_delta: turnIndex === 1 ? "Let's start." : `Follow-up ${turnIndex}.`,
        },
      });
      line({
        event: "step_update",
        step_update: {
          conversation_id: convId,
          step_index: turnIndex * 10 + 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "call_mcp_tool",
          tool_info: {
            name: "call_mcp_tool",
            parameters: {
              ServerName: "socrates-ui_ui",
              ToolName: "ask_question",
              Arguments: { id: `q${turnIndex}`, kind: "open", prompt: "What do you know?" },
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
      const char = turnIndex === 1 ? "A" : "D";
      const title = turnIndex === 1 ? "Big Lesson" : `Big Lesson ${turnIndex}`;
      const fullHtml = `<div>${char.repeat(1200)}</div>`;
      const truncatedHtml = `${fullHtml.slice(0, 512)}…`;
      // Simulate ui-mcp writing the full payload before agy emits the truncated step_update.
      logUiCall({ tool: "show_lesson", input: { title, html: fullHtml }, valid: true });
      line({
        event: "step_update",
        step_update: {
          conversation_id: convId,
          step_index: turnIndex,
          state: "DONE",
          step_type: "tool",
          tool_name: "call_mcp_tool",
          tool_info: {
            name: "call_mcp_tool",
            parameters: {
              ServerName: "socrates-ui_ui",
              ToolName: "show_lesson",
              Arguments: { title, html: truncatedHtml },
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
    case "retry-lesson":
    case "retry-lesson-unlogged": {
      // Call 1 lacks a title and fails validation; the model retries with a valid Call 2.
      const bad = { html: `<div>${"B".repeat(1500)}</div>` };
      const good = { title: "Retried", html: `<section>${"C".repeat(1500)}</section>` };
      if (mode === "retry-lesson") logUiCall({ tool: "show_lesson", input: bad, valid: false });
      uiStep(1, "show_lesson", bad, "invalid arguments: title is required");
      logUiCall({ tool: "show_lesson", input: good, valid: true });
      uiStep(2, "show_lesson", good);
      line({
        event: "result",
        result: { conversation_id: convId, status: "SUCCESS", response: "", duration_seconds: 9 },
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
      process.exit(3);
      break;
    case "error-result":
      line({
        event: "result",
        result: { conversation_id: convId, status: "ERROR", error: "quota exceeded" },
      });
      process.exit(1);
      break;
    case "silent":
      process.exit(0);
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
      break;
  }
});
