/** Plugin & MCP server name staged into each session's work dir for `agy`. */
export const AGY_UI_PLUGIN_NAME = "socrates-ui";
export const AGY_UI_MCP_SERVER = `${AGY_UI_PLUGIN_NAME}_ui`;

export interface AgySessionArgs {
  /** Existing agy conversation id to resume; omitted on the first cold start. */
  conversationId?: string;
  /** Optional read-only reference directory exposed via `--add-dir`. */
  contextDir?: string;
  /** Optional model override (`AGY_MODEL`). */
  model?: string;
}

/**
 * Read-only tutor: no shell, no writes, no edits. Files are saved only through ui-mcp's
 * create-only `create_tutor_file`.
 */
const AGY_SETTINGS = JSON.stringify({
  permissions: {
    allow: ["read_file(*)", `mcp(${AGY_UI_MCP_SERVER}/*)`],
    deny: ["command(*)", "write_file(*)", "edit_file(*)"],
  },
});

/**
 * argv (without the executable) for a persistent `agy --input-format stream-json` session
 * process. Verified against live `agy` CLI: `--input-format stream-json --output-format
 * stream-json` (without `-p`) reads one NDJSON user message per turn from stdin and stays
 * alive across turns until stdin closes or the process is stopped.
 */
export function agySessionArgs(a: AgySessionArgs): string[] {
  return [
    "--input-format",
    "stream-json",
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

/**
 * Serializes one learner turn as an Agy `--input-format stream-json` stdin NDJSON line.
 * Wire format verified against live `agy` CLI:
 * `{"event":"user","message":{"role":"user","content":"..."}}`.
 */
export function agyUserMessage(content: string): string {
  return JSON.stringify({
    event: "user",
    message: { role: "user", content },
  });
}
