import { describe, expect, it } from "vitest";
import { agyTurnArgs } from "./agy-args.js";
import { claudeTurnArgs } from "./claude-args.js";

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

describe("claudeTurnArgs", () => {
  const args = claudeTurnArgs({
    input: "Teach me SQL",
    sessionId: "11111111-1111-4111-8111-111111111111",
    isFirst: true,
    mcpConfigPath: "/cfg/ui-mcp.json",
    systemPromptPath: "/cfg/ui-protocol.md",
  });

  it("offers only read-only built-in tools", () => {
    expect(flag(args, "--tools")).toBe("Read,Glob,Grep,WebSearch,WebFetch,Skill");
    const allowed = flag(args, "--allowedTools")!.split(" ");
    expect(allowed).toEqual([
      "Read",
      "Glob",
      "Grep",
      "WebSearch",
      "WebFetch",
      "Skill",
      "mcp__ui__*",
    ]);
  });

  it("disables Bash, Edit and Write", () => {
    for (const tool of ["Bash", "Edit", "Write"]) {
      expect(flag(args, "--tools")!.split(",")).not.toContain(tool);
      expect(flag(args, "--allowedTools")!.split(" ")).not.toContain(tool);
      expect(flag(args, "--disallowedTools")!.split(" ")).toContain(tool);
    }
  });

  it("does not auto-accept edits", () => {
    expect(flag(args, "--permission-mode")).toBe("default");
    expect(args).not.toContain("acceptEdits");
  });
});

describe("agyTurnArgs", () => {
  const args = agyTurnArgs({ input: "Teach me SQL" });
  const settings = JSON.parse(flag(args, "--settings")!) as {
    permissions: { allow: string[]; deny: string[] };
  };

  it("denies shell commands, file writes and edits", () => {
    expect(settings.permissions.deny).toEqual(["command(*)", "write_file(*)", "edit_file(*)"]);
  });

  it("allows only reads and the Socrates UI MCP server", () => {
    expect(settings.permissions.allow).toEqual(["read_file(*)", "mcp(socrates-ui_ui/*)"]);
  });
});
