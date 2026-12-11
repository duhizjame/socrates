/**
 * Record one real tutor turn as a stream-json fixture.
 *
 *   pnpm capture "<prompt>" [--name <fixture>] [--resume <sessionId>]
 *
 * Runs `claude -p` with the production flags (same argv as ClaudeCliAdapter), writes
 * stdout to fixtures/<name>.jsonl and prints a short summary of the tool calls.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { claudeSessionArgs, claudeUserMessage } from "@socrates/server/harness/claude-args";
import { renderUiProtocol } from "@socrates/server/harness/ui-protocol";
import { uiMcpConfig } from "@socrates/ui-mcp/config";

const root = resolve(import.meta.dirname, "..");
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { name: { type: "string" }, resume: { type: "string" } },
});
const input = positionals.join(" ").trim();
if (!input) {
  console.error('usage: pnpm capture "<prompt>" [--name <fixture>] [--resume <sessionId>]');
  process.exit(2);
}

const sessionId = values.resume ?? randomUUID();
const name = values.name ?? `capture-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const dataDir = join(root, "data", "capture");
const cwd = join(dataDir, "work", sessionId);
const mcpConfigPath = join(dataDir, "ui-mcp.json");
mkdirSync(cwd, { recursive: true });
mkdirSync(join(root, "fixtures"), { recursive: true });
writeFileSync(mcpConfigPath, JSON.stringify(uiMcpConfig(), null, 2));
const systemPromptPath = join(dataDir, "ui-protocol.claude.md");
writeFileSync(
  systemPromptPath,
  await renderUiProtocol(join(root, "prompt", "ui-protocol.md"), "claude"),
);

const args = claudeSessionArgs({
  sessionId,
  isFirst: !values.resume,
  mcpConfigPath,
  systemPromptPath,
});

console.error(`session ${sessionId} → fixtures/${name}.jsonl`);
const started = Date.now();
const child = spawn("claude", args, { cwd, stdio: ["pipe", "pipe", "inherit"] });
child.stdin.end(`${claudeUserMessage(input)}\n`);
let stdout = "";
child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));

const code: number = await new Promise((done) => child.on("close", (c) => done(c ?? 1)));
// Keep fixtures free of local paths (also in the CLI's dash-encoded project dir names).
const redact = (text: string, from: string, to: string) =>
  text.replaceAll(from, to).replaceAll(from.replaceAll("/", "-"), to.replaceAll("/", "-"));
const fixture = redact(redact(stdout, root, "/repo"), homedir(), "/home/user");
writeFileSync(join(root, "fixtures", `${name}.jsonl`), fixture);

const toolCalls: string[] = [];
let finalText = "";
for (const line of fixture.split("\n")) {
  if (!line.trim()) continue;
  try {
    const msg = JSON.parse(line);
    if (msg.type === "assistant") {
      for (const block of msg.message?.content ?? []) {
        if (block.type === "tool_use") toolCalls.push(block.name);
        if (block.type === "text") finalText = block.text;
      }
    }
  } catch {
    /* summary only */
  }
}
console.error(`exit ${code} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.error(`tool calls: ${toolCalls.join(", ") || "(none)"}`);
console.error(`last text: ${finalText.slice(0, 300)}`);
console.error(`resume with: pnpm capture "<answer>" --resume ${sessionId}`);
process.exit(code);
