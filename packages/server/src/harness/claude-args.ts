import { UI_TOOL_PREFIX } from "@socrates/protocol";

/**
 * Built-in tools the tutor gets (spec §2), plus Skill to load socratic-tutor. Read-only on
 * purpose: no Bash, Edit or Write. The tutor saves files only through ui-mcp's create-only
 * `create_tutor_file`.
 */
const BUILTIN_TOOLS = ["Read", "Glob", "Grep", "WebSearch", "WebFetch", "Skill"];
/** Belt and braces on top of `--tools`: never allowed, even if a setting re-enables them. */
const DISALLOWED_TOOLS = ["Bash", "Edit", "Write", "NotebookEdit"];

/** Constant argv tail shared by every persistent session process. */
const FIXED_ARGS = [
  "--output-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
  "--strict-mcp-config",
  "--tools",
  BUILTIN_TOOLS.join(","),
  // Keep user skills (socratic-tutor) but not the user's personal hooks.
  "--settings",
  JSON.stringify({ disableAllHooks: true }),
  "--allowedTools",
  [...BUILTIN_TOOLS, `${UI_TOOL_PREFIX}*`].join(" "),
  "--disallowedTools",
  DISALLOWED_TOOLS.join(" "),
  "--permission-mode",
  "default",
];

export interface ClaudeSessionArgs {
  sessionId: string;
  /** First cold start creates the CLI session with this id; later cold starts resume it. */
  isFirst: boolean;
  mcpConfigPath: string;
  systemPromptPath: string;
  /** Optional read-only reference directory exposed to Claude via `--add-dir`. */
  contextDir?: string;
}

/**
 * argv (without the executable) for a persistent `claude -p --input-format stream-json`
 * session process. Verified against live `claude` CLI: `-p --input-format stream-json
 * --output-format stream-json` reads one NDJSON user message per turn from stdin and stays
 * alive across turns until stdin closes or the process is stopped.
 */
export function claudeSessionArgs(a: ClaudeSessionArgs): string[] {
  return [
    "-p",
    "--input-format",
    "stream-json",
    ...(a.isFirst ? ["--session-id", a.sessionId] : ["--resume", a.sessionId]),
    "--mcp-config",
    a.mcpConfigPath,
    "--append-system-prompt-file",
    a.systemPromptPath,
    ...(a.contextDir ? ["--add-dir", a.contextDir] : []),
    ...FIXED_ARGS,
  ];
}

/**
 * Serializes one learner turn as a Claude `--input-format stream-json` stdin NDJSON line.
 * Wire format verified against live `claude` CLI:
 * `{"type":"user","message":{"role":"user","content":"..."}}`.
 */
export function claudeUserMessage(content: string): string {
  return JSON.stringify({
    type: "user",
    message: { role: "user", content },
  });
}
