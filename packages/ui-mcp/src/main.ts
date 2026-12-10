#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createUiServer } from "./server.js";

const idx = process.argv.indexOf("--event-log");
const eventLogPath = idx !== -1 ? process.argv[idx + 1] : undefined;

await createUiServer(
  eventLogPath
    ? {
        onToolCall: (tool, input) => {
          appendFileSync(eventLogPath, `${JSON.stringify({ tool, input })}\n`);
        },
      }
    : {},
).connect(new StdioServerTransport());
