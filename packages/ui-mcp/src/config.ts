import { fileURLToPath } from "node:url";
import { UI_MCP_SERVER_NAME } from "@socrates/protocol";

export interface UiMcpConfigOptions {
  /** Optional NDJSON file where validated tool calls are appended with untruncated args. */
  eventLogPath?: string;
}

/**
 * The `--mcp-config` document for the tutor. Paths are absolute because the CLI runs
 * with the session work dir as cwd. Runs the built JS (resolved the same from src/ and
 * dist/), not TS, to keep per-turn startup low.
 */
export function uiMcpConfig(opts: UiMcpConfigOptions = {}) {
  const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
  const args = opts.eventLogPath ? [entry, "--event-log", opts.eventLogPath] : [entry];
  return {
    mcpServers: {
      [UI_MCP_SERVER_NAME]: { type: "stdio", command: process.execPath, args },
    },
  };
}
