#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createUiServer, tapUiToolCalls } from "./server.js";

const flag = (name: string) => {
  const idx = process.argv.indexOf(name);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
};
const eventLogPath = flag("--event-log");
const tutorDir = flag("--tutor-dir");

const transport = new StdioServerTransport();
await createUiServer(tutorDir ? { tutorDir } : {}).connect(transport);
// Every UI call, invalid ones too, with untruncated args: written synchronously, so the
// line is on disk before the CLI sees the tool result and reports the call.
if (eventLogPath) {
  tapUiToolCalls(transport, (call) => appendFileSync(eventLogPath, `${JSON.stringify(call)}\n`));
}
