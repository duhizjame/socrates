import { fileURLToPath } from "node:url";
import { UI_MCP_SERVER_NAME } from "@socrates/protocol";

export interface UiMcpConfigOptions {
  /** Optional NDJSON file where every UI tool call (valid or not) is appended with untruncated args. */
  eventLogPath?: string;
  /** Enables the create-only `create_tutor_file` tool, writing under this directory. */
  tutorDir?: string;
}

/**
 * The `--mcp-config` document for the tutor. Paths are absolute because the CLI runs
 * with the session work dir as cwd. Runs the built JS (resolved the same from src/ and
 * dist/), not TS, to keep per-turn startup low.
 */
export function uiMcpConfig(opts: UiMcpConfigOptions = {}) {
  const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
  const args = [
    entry,
    ...(opts.eventLogPath ? ["--event-log", opts.eventLogPath] : []),
    ...(opts.tutorDir ? ["--tutor-dir", opts.tutorDir] : []),
  ];
  return {
    mcpServers: {
      [UI_MCP_SERVER_NAME]: { type: "stdio", command: process.execPath, args },
    },
  };
}
