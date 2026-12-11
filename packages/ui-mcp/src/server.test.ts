import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TUTOR_FILE_TOOL, UI_TOOLS } from "@socrates/protocol";
import { ASK_QUESTION_RESULT, createUiServer, tapUiToolCalls } from "./index.js";

let client: Client;

beforeEach(async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createUiServer().connect(serverTransport);
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
});

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text?: string }[];
  return content.map((c) => c.text ?? "").join("");
}

const map = {
  topic: "SQL window functions",
  target: 4,
  skills: [{ id: "partition", name: "PARTITION BY", level: 2, focus: true }],
};

describe("ui-mcp", () => {
  it("lists the three UI tools with input schemas", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(UI_TOOLS).sort());
    const ask = tools.find((t) => t.name === "ask_question");
    expect(ask?.inputSchema.properties).toHaveProperty("prompt");
    expect(ask?.description).toMatch(/end your message/i);
  });

  it("returns ok for a valid update_skill_map", async () => {
    const result = await client.callTool({ name: "update_skill_map", arguments: map });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("ok");
  });

  it("returns ok for a valid show_lesson", async () => {
    const result = await client.callTool({
      name: "show_lesson",
      arguments: { title: "Frames", html: "<p>hi</p>" },
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("ok");
  });

  it("tells the model to stop after ask_question", async () => {
    const result = await client.callTool({
      name: "ask_question",
      arguments: { id: "q1", kind: "predict", prompt: "What does this return?" },
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(ASK_QUESTION_RESULT);
  });

  it("returns the validation error as tool text for invalid input", async () => {
    const result = await client.callTool({
      name: "update_skill_map",
      arguments: { ...map, skills: [{ id: "x", name: "X", level: 6 }] },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/level/);
  });

  it("rejects an oversized lesson", async () => {
    const result = await client.callTool({
      name: "show_lesson",
      arguments: { title: "Big", html: "a".repeat(200 * 1024 + 1) },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/bytes/);
  });

  it("invokes onToolCall with full validated payloads", async () => {
    const calls: { name: string; input: unknown }[] = [];
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createUiServer({ onToolCall: (name, input) => calls.push({ name, input }) }).connect(st);
    const c = new Client({ name: "test-cb", version: "0.0.0" });
    await c.connect(ct);
    const html = `<p>${"x".repeat(1000)}</p>`;
    await c.callTool({ name: "show_lesson", arguments: { title: "Long", html } });
    await c.close();
    expect(calls).toEqual([{ name: "show_lesson", input: { title: "Long", html } }]);
  });

  it("taps every UI tool call in order, invalid ones included, before it is handled", async () => {
    const calls: unknown[] = [];
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createUiServer().connect(st);
    tapUiToolCalls(st, (call) => calls.push(call));
    const c = new Client({ name: "test-tap", version: "0.0.0" });
    await c.connect(ct);
    const html = `<p>${"x".repeat(1000)}</p>`;
    const invalid = await c.callTool({ name: "show_lesson", arguments: { html } });
    expect(invalid.isError).toBe(true);
    await c.callTool({ name: "show_lesson", arguments: { title: "Long", html } });
    await c.callTool({ name: "not_a_ui_tool", arguments: {} }).catch(() => {});
    await c.close();
    expect(calls).toEqual([
      { tool: "show_lesson", input: { html }, valid: false },
      { tool: "show_lesson", input: { title: "Long", html }, valid: true },
    ]);
  });

  it("does not offer create_tutor_file without a tutor dir", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain(TUTOR_FILE_TOOL);
  });
});

describe("create_tutor_file", () => {
  let root: string;
  let tutorDir: string;
  let tutor: Client;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "socrates-tutor-"));
    tutorDir = join(root, "tutor-data");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createUiServer({ tutorDir }).connect(st);
    tutor = new Client({ name: "test-tutor", version: "0.0.0" });
    await tutor.connect(ct);
  });

  afterEach(async () => {
    await tutor.close();
  });

  const create = (path: string, content = "# Notes\n") =>
    tutor.callTool({ name: TUTOR_FILE_TOOL, arguments: { path, content } });

  it("is listed when a tutor dir is configured", async () => {
    const { tools } = await tutor.listTools();
    const tool = tools.find((t) => t.name === TUTOR_FILE_TOOL);
    expect(tool?.inputSchema.properties).toHaveProperty("path");
    expect(tool?.description).toMatch(/never overwrite/i);
  });

  it("creates a new file, with parent folders, under the tutor dir", async () => {
    const result = await create("notes/summary.md", "# Summary\n");
    expect(result.isError).toBeFalsy();
    expect(readFileSync(join(tutorDir, "notes", "summary.md"), "utf8")).toBe("# Summary\n");
    expect(textOf(result)).toContain("notes/summary.md");
  });

  it("refuses to overwrite an existing file", async () => {
    mkdirSync(join(tutorDir, "notes"), { recursive: true });
    writeFileSync(join(tutorDir, "notes", "summary.md"), "original");
    const result = await create("notes/summary.md", "clobbered");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/already exists/);
    expect(readFileSync(join(tutorDir, "notes", "summary.md"), "utf8")).toBe("original");
  });

  it.each(["../README.md", "notes/../../README.md", "/etc/passwd", "../x/../y.md"])(
    "refuses to escape the tutor dir with %s",
    async (path) => {
      writeFileSync(join(root, "README.md"), "repo readme");
      const result = await create(path, "pwned");
      expect(result.isError).toBe(true);
      expect(readFileSync(join(root, "README.md"), "utf8")).toBe("repo readme");
      expect(existsSync(join(root, "y.md"))).toBe(false);
    },
  );

  it("refuses to write through a symlink that leaves the tutor dir", async () => {
    const outside = mkdtempSync(join(tmpdir(), "socrates-outside-"));
    mkdirSync(tutorDir, { recursive: true });
    symlinkSync(outside, join(tutorDir, "link"));
    const result = await create("link/evil.md");
    expect(result.isError).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses to replace a dangling symlink", async () => {
    const target = join(mkdtempSync(join(tmpdir(), "socrates-outside-")), "target.md");
    mkdirSync(tutorDir, { recursive: true });
    symlinkSync(target, join(tutorDir, "dangling.md"));
    const result = await create("dangling.md");
    expect(result.isError).toBe(true);
    expect(existsSync(target)).toBe(false);
  });
});
