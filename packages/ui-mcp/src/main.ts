#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createUiServer } from "./server.js";

const flag = (name: string) => {
  const idx = process.argv.indexOf(name);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
};
const eventLogPath = flag("--event-log");
const tutorDir = flag("--tutor-dir");

await createUiServer({
  ...(eventLogPath
    ? {
        onToolCall: (tool, input) => {
          appendFileSync(eventLogPath, `${JSON.stringify({ tool, input })}\n`);
        },
      }
    : {}),
  ...(tutorDir ? { tutorDir } : {}),
}).connect(new StdioServerTransport());
