import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  LESSON_HTML_MAX_BYTES,
  UI_MCP_SERVER_NAME,
  UI_TOOLS,
  type UiToolName,
} from "@socrates/protocol";

export const ASK_QUESTION_RESULT =
  "ok — the learner now sees the question. End your turn with an empty reply: no more text.";

const TOOL_TEXT: Record<UiToolName, { description: string; result: string }> = {
  update_skill_map: {
    description:
      "Render the learner's skill map in the UI. Call it instead of drawing an ASCII map: " +
      "after the diagnostic, after every level change, and when asked to show progress. " +
      "Always send the full map, and reuse the same skill ids on every call.",
    result: "ok",
  },
  show_lesson: {
    description:
      "Show a rich HTML lesson (tables, diagrams, worked examples, small interactive demos). " +
      "The HTML must be self-contained: inline CSS and JS only, no external URLs, fonts, " +
      `images or network requests (they are blocked). Max ${LESSON_HTML_MAX_BYTES / 1024} KB.`,
    result: "ok",
  },
  ask_question: {
    description:
      "Ask the learner a question. Every question to the learner must go through this tool. " +
      "After calling it, end your message immediately and wait for the answer.",
    result: ASK_QUESTION_RESULT,
  },
};

export interface UiServerOptions {
  /** Called synchronously after Zod validation for each UI tool invocation. */
  onToolCall?: (name: UiToolName, input: unknown) => void;
}

/**
 * Stateless MCP server whose tools validate their input and optionally mirror the full
 * payload to an event log (used by harnesses whose stream output truncates tool args).
 * Invalid input comes back to the model as an error result (SDK validation) so it can
 * fix the call in the same turn.
 */
export function createUiServer(opts: UiServerOptions = {}): McpServer {
  const server = new McpServer({ name: UI_MCP_SERVER_NAME, version: "0.1.0" });
  for (const name of Object.keys(UI_TOOLS) as UiToolName[]) {
    const { description, result } = TOOL_TEXT[name];
    server.registerTool(name, { description, inputSchema: UI_TOOLS[name] }, (input: unknown) => {
      opts.onToolCall?.(name, input);
      return { content: [{ type: "text" as const, text: result }] };
    });
  }
  return server;
}
