#!/usr/bin/env node
// Stand-in for the `claude` CLI (`-p --input-format stream-json --output-format stream-json`)
// in adapter tests. Behaviour comes from env vars:
//   FAKE_CLAUDE_MODE       ok | fail | hang | hang-with-child | error-result | silent (default ok)
//   FAKE_CLAUDE_CHILD_PID  hang-with-child: where to write the background child's pid
//   FAKE_CLAUDE_FIXTURE    stream-json file to print in "ok" mode
//   FAKE_CLAUDE_FIXTURES   comma-separated fixtures for consecutive warm turns
//   FAKE_CLAUDE_ARGV       if set, { args, cwd, pid } is written there as JSON on each spawn
//   FAKE_CLAUDE_SPAWNS     if set, each spawn appends its pid + "\n"
//   FAKE_CLAUDE_STDIN      if set, each received stdin line is appended + "\n"
//   FAKE_CLAUDE_LOGGED_IN  "false" to report logged out
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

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
if (env.FAKE_CLAUDE_ARGV) {
  writeFileSync(
    env.FAKE_CLAUDE_ARGV,
    JSON.stringify({ args, cwd: process.cwd(), pid: process.pid }),
  );
}
if (env.FAKE_CLAUDE_SPAWNS) {
  appendFileSync(env.FAKE_CLAUDE_SPAWNS, `${process.pid}\n`);
}

const line = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const delta = (text) =>
  line({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_delta", delta: { type: "text_delta", text } },
  });

const fixtures = env.FAKE_CLAUDE_FIXTURES
  ? env.FAKE_CLAUDE_FIXTURES.split(",")
  : env.FAKE_CLAUDE_FIXTURE
    ? [env.FAKE_CLAUDE_FIXTURE]
    : [];
let turnIndex = 0;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (raw) => {
  if (!raw.trim()) return;
  if (env.FAKE_CLAUDE_STDIN) appendFileSync(env.FAKE_CLAUDE_STDIN, `${raw}\n`);

  switch (env.FAKE_CLAUDE_MODE ?? "ok") {
    case "ok": {
      const file = fixtures[Math.min(turnIndex, fixtures.length - 1)];
      turnIndex++;
      if (file) process.stdout.write(readFileSync(file, "utf8"));
      break;
    }
    case "fail":
      delta("partial");
      for (let i = 1; i <= 30; i++) process.stderr.write(`stderr line ${i}\n`);
      process.exit(3);
      break;
    case "error-result":
      line({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "API overloaded",
      });
      process.exit(1);
      break;
    case "silent":
      process.exit(0);
      break;
    case "hang":
      delta("thinking…");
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
      break;
    }
  }
});
