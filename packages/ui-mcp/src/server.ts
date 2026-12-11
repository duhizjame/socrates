import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  LESSON_HTML_MAX_BYTES,
  TUTOR_DIR_NAME,
  TUTOR_FILE_TOOL,
  TutorFile,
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
  /** Enables `create_tutor_file`, which creates new files (never overwrites) under this dir. */
  tutorDir?: string;
}

const TUTOR_FILE_DESCRIPTION =
  `Save a NEW file (study notes, cheat sheets, exercises, HTML) under ./${TUTOR_DIR_NAME}/. ` +
  `\`path\` is relative to ${TUTOR_DIR_NAME}/; missing folders are created. This tool can ` +
  "never overwrite or modify an existing file: pick a new name instead. It is the only way " +
  "to write files.";

class TutorFileError extends Error {}

const isInside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** `path` itself if it exists, else its closest existing ancestor. */
async function closestExisting(path: string): Promise<string> {
  for (let p = path; ; p = dirname(p)) {
    try {
      await stat(p);
      return p;
    } catch {
      if (dirname(p) === p) return p;
    }
  }
}

/**
 * Creates `relPath` under `tutorDir` with `content`, refusing absolute paths, `..` escapes,
 * symlinked folders that resolve outside `tutorDir`, and any existing file (`O_CREAT | O_EXCL`,
 * which also refuses to follow a symlink in the final component). Returns the created path
 * relative to `tutorDir`.
 */
export async function createTutorFile(
  tutorDir: string,
  relPath: string,
  content: string,
): Promise<string> {
  const escape = new TutorFileError(`path must stay inside ${TUTOR_DIR_NAME}/: ${relPath}`);
  const root = resolve(tutorDir);
  const target = resolve(root, relPath);
  if (isAbsolute(relPath) || !isInside(root, target)) throw escape;

  await mkdir(root, { recursive: true });
  const realRoot = await realpath(root);
  const parent = dirname(target);
  const inRoot = async (dir: string) => {
    const real = await realpath(dir);
    return real === realRoot || isInside(realRoot, real);
  };
  if (!(await inRoot(await closestExisting(parent)))) throw escape;
  await mkdir(parent, { recursive: true });
  if (!(await inRoot(parent))) throw escape;

  try {
    await writeFile(join(await realpath(parent), basename(target)), content, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new TutorFileError(`file already exists, choose a new name: ${relPath}`);
    }
    throw error;
  }
  return relative(root, target).split(sep).join("/");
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
  const { tutorDir } = opts;
  if (tutorDir) {
    server.registerTool(
      TUTOR_FILE_TOOL,
      { description: TUTOR_FILE_DESCRIPTION, inputSchema: TutorFile },
      async ({ path, content }: TutorFile) => {
        try {
          const created = await createTutorFile(tutorDir, path, content);
          return {
            content: [{ type: "text" as const, text: `created ${TUTOR_DIR_NAME}/${created}` }],
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { isError: true, content: [{ type: "text" as const, text: message }] };
        }
      },
    );
  }
  return server;
}

/** One `tools/call` request for a UI tool, as the model sent it. */
export interface UiToolCall {
  tool: UiToolName;
  input: unknown;
  /** Whether `input` passes the tool's schema (an invalid call gets an error result). */
  valid: boolean;
}

const isUiToolName = (name: unknown): name is UiToolName =>
  typeof name === "string" && Object.hasOwn(UI_TOOLS, name);

/**
 * Reports every UI tool call `transport` receives, valid or not, in arrival order and
 * before the server answers it. Unlike `onToolCall` (valid calls only), this lets a reader
 * pair each call with the harness's record of it even when the model retries a call the
 * server refused. Call it after `server.connect(transport)`, which installs the handler
 * this wraps.
 */
export function tapUiToolCalls(transport: Transport, onCall: (call: UiToolCall) => void): void {
  const handle = transport.onmessage;
  transport.onmessage = (message, extra) => {
    if ("method" in message && message.method === "tools/call") {
      const params = (message.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (isUiToolName(params.name)) {
        const valid = UI_TOOLS[params.name].safeParse(params.arguments).success;
        onCall({ tool: params.name, input: params.arguments, valid });
      }
    }
    handle?.(message, extra);
  };
}
