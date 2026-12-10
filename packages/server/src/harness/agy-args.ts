/** Plugin & MCP server name staged into each session's work dir for `agy`. */
export const AGY_UI_PLUGIN_NAME = "socrates-ui";
export const AGY_UI_MCP_SERVER = `${AGY_UI_PLUGIN_NAME}_ui`;

export interface AgyTurnArgs {
  input: string;
  /** Existing agy conversation id to resume; omitted on the first turn. */
  conversationId?: string;
  /** Optional read-only reference directory exposed via `--add-dir`. */
  contextDir?: string;
  /** Optional model override (`AGY_MODEL`). */
  model?: string;
}

const AGY_SETTINGS = JSON.stringify({
  permissions: {
    allow: ["command(*)", "read_file(*)", `mcp(${AGY_UI_MCP_SERVER}/*)`],
    deny: ["write_file(*)"],
  },
});

/** argv (without the executable) for one `agy -p` turn. */
export function agyTurnArgs(a: AgyTurnArgs): string[] {
  return [
    "-p",
    a.input,
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    "--settings",
    AGY_SETTINGS,
    ...(a.conversationId ? ["--resume", a.conversationId] : []),
    ...(a.contextDir ? ["--add-dir", a.contextDir] : []),
    ...(a.model ? ["--model", a.model] : []),
  ];
}
