import { UI_TOOL_PREFIX } from "@socrates/protocol";

/**
 * Built-in tools the tutor gets (spec §2), plus Skill to load socratic-tutor. Read-only on
 * purpose: no Bash, Edit or Write. The tutor saves files only through ui-mcp's create-only
 * `create_tutor_file`.
 */
const BUILTIN_TOOLS = ["Read", "Glob", "Grep", "WebSearch", "WebFetch", "Skill"];
/** Belt and braces on top of `--tools`: never allowed, even if a setting re-enables them. */
const DISALLOWED_TOOLS = ["Bash", "Edit", "Write", "NotebookEdit"];

/** Constant argv tail shared by every turn. */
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

export interface ClaudeTurnArgs {
  input: string;
  sessionId: string;
  /** First turn creates the CLI session with this id; later turns resume it. */
  isFirst: boolean;
  mcpConfigPath: string;
  systemPromptPath: string;
  /** Optional read-only reference directory exposed to Claude via `--add-dir`. */
  contextDir?: string;
}

/** argv (without the executable) for one `claude -p` turn, as in spec §3. */
export function claudeTurnArgs(a: ClaudeTurnArgs): string[] {
  return [
    "-p",
    a.input,
    ...(a.isFirst ? ["--session-id", a.sessionId] : ["--resume", a.sessionId]),
    "--mcp-config",
    a.mcpConfigPath,
    "--append-system-prompt-file",
    a.systemPromptPath,
    ...(a.contextDir ? ["--add-dir", a.contextDir] : []),
    ...FIXED_ARGS,
  ];
}
