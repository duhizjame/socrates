#!/usr/bin/env node
// Stand-in for the `claude` CLI in adapter tests. Behaviour comes from env vars:
//   FAKE_CLAUDE_MODE     ok | fail | hang | hang-with-child | error-result | silent
//                        (default ok)
//   FAKE_CLAUDE_CHILD_PID  hang-with-child: where to write the background child's pid
//   FAKE_CLAUDE_FIXTURE  stream-json file to print in "ok" mode
//   FAKE_CLAUDE_ARGV     if set, argv and cwd are written there as JSON
//   FAKE_CLAUDE_LOGGED_IN  "false" to report logged out
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const env = process.env;

if (args[0] === "--version") {
  console.log("9.9.9 (Claude Code)");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  const loggedIn = env.FAKE_CLAUDE_LOGGED_IN !== "false";
  console.log(JSON.stringify({ loggedIn, email: "someone@example.com" }));
  process.exit(loggedIn ? 0 : 1);
}
if (env.FAKE_CLAUDE_ARGV)
  writeFileSync(env.FAKE_CLAUDE_ARGV, JSON.stringify({ args, cwd: process.cwd() }));

const line = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const delta = (text) =>
  line({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_delta", delta: { type: "text_delta", text } },
  });

switch (env.FAKE_CLAUDE_MODE ?? "ok") {
  case "ok":
    process.stdout.write(readFileSync(env.FAKE_CLAUDE_FIXTURE, "utf8"));
    break;
  case "fail":
    delta("partial");
    for (let i = 1; i <= 30; i++) process.stderr.write(`stderr line ${i}\n`);
    process.exitCode = 3;
    break;
  case "error-result":
    line({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "API overloaded",
    });
    process.exitCode = 1;
    break;
  case "silent":
    break;
  case "hang":
    delta("thinking…");
    setInterval(() => {}, 1000);
    break;
  case "hang-with-child": {
    // A background process that ignores SIGTERM and holds the inherited stdout open.
    const child = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    writeFileSync(env.FAKE_CLAUDE_CHILD_PID, String(child.pid));
    delta("thinking…");
    setInterval(() => {}, 1000);
    break;
  }
}
