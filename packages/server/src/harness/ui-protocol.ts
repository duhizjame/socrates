import { readFile } from "node:fs/promises";
import { TUTOR_FILE_TOOL, UI_TOOL_PREFIX, UI_TOOLS } from "@socrates/protocol";

const PLACEHOLDER = /\{\{ui:([a-z_]+)\}\}/g;
const TOOLS = new Set<string>([...Object.keys(UI_TOOLS), TUTOR_FILE_TOOL]);

/**
 * How each CLI names a ui-mcp tool: claude prefixes MCP tools with `mcp__ui__`; agy calls
 * them by their plain name through `call_mcp_tool`.
 */
const TOOL_NAME = {
  claude: (tool: string) => UI_TOOL_PREFIX + tool,
  agy: (tool: string) => tool,
};

/**
 * `prompt/ui-protocol.md` with every `{{ui:<tool>}}` replaced by the name `harness` shows
 * the model for that ui-mcp tool, so no harness reads another harness's tool names.
 */
export async function renderUiProtocol(
  templatePath: string,
  harness: keyof typeof TOOL_NAME,
): Promise<string> {
  const toolName = TOOL_NAME[harness];
  const template = await readFile(templatePath, "utf8");
  return template.replace(PLACEHOLDER, (match, tool: string) => {
    if (!TOOLS.has(tool)) throw new Error(`${templatePath}: unknown UI tool in ${match}`);
    return toolName(tool);
  });
}
