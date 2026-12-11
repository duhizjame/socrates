import { describe, expect, it } from "vitest";
import { uiMcpConfig } from "./config.js";

const argsOf = (config: ReturnType<typeof uiMcpConfig>) => config.mcpServers.ui.args;

describe("uiMcpConfig", () => {
  it("runs the built entry point without options", () => {
    const args = argsOf(uiMcpConfig());
    expect(args).toHaveLength(1);
    expect(args[0]).toMatch(/dist\/main\.js$/);
  });

  it("passes the event log and the tutor dir", () => {
    const args = argsOf(
      uiMcpConfig({ eventLogPath: "/s/events.jsonl", tutorDir: "/w/tutor-data" }),
    );
    expect(args.slice(1)).toEqual([
      "--event-log",
      "/s/events.jsonl",
      "--tutor-dir",
      "/w/tutor-data",
    ]);
  });
});
