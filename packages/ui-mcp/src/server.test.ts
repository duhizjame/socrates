import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UI_TOOLS } from "@socrates/protocol";
import { ASK_QUESTION_RESULT, createUiServer } from "./index.js";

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
});
