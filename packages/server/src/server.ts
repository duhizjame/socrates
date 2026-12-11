import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { uiMcpConfig } from "@socrates/ui-mcp/config";
import type { FastifyInstance } from "fastify";
import { REPO_ROOT, type Config } from "./config.js";
import {
  AgyCliAdapter,
  ClaudeCliAdapter,
  FakeHarness,
  type HarnessAdapter,
} from "./harness/index.js";
import { buildApp, type AppOptions } from "./http/index.js";
import { Store } from "./store/store.js";

/** Recorded turns `HARNESS=fake` replays in order: diagnostic, placement, then answers. */
const FAKE_FIXTURES = [
  "diagnostic-first-turn",
  "diagnostic-complete-skill-map",
  "answer-plain",
  "answer-plain-2",
].map((name) => join(REPO_ROOT, "fixtures", `${name}.jsonl`));
const FAKE_LINE_DELAY_MS = 10;

async function createHarness(config: Config): Promise<HarnessAdapter> {
  if (config.harness === "fake") {
    return new FakeHarness(FAKE_FIXTURES, { lineDelayMs: FAKE_LINE_DELAY_MS });
  }
  if (config.harness === "agy") {
    return new AgyCliAdapter({
      systemPromptPath: join(REPO_ROOT, "prompt", "ui-protocol.md"),
      timeoutMs: config.turnTimeoutMs,
      model: config.agyModel,
    });
  }
  // Generated at startup: the CLI runs in the session work dir, so paths are absolute.
  const mcpConfigPath = join(config.dataDir, "ui-mcp.json");
  await mkdir(config.dataDir, { recursive: true });
  await writeFile(mcpConfigPath, JSON.stringify(uiMcpConfig(), null, 2));
  return new ClaudeCliAdapter({
    mcpConfigPath,
    systemPromptPath: join(REPO_ROOT, "prompt", "ui-protocol.md"),
    timeoutMs: config.turnTimeoutMs,
  });
}

/** The app for `config`, serving the web build when there is one. */
export async function createServer(
  config: Config,
  overrides: Pick<AppOptions, "logger"> = {},
): Promise<FastifyInstance> {
  const webDir = join(REPO_ROOT, "packages", "web", "dist");
  return buildApp({
    store: new Store(config.dataDir),
    harness: await createHarness(config),
    staticDir: existsSync(join(webDir, "index.html")) ? webDir : undefined,
    allowedHosts: [config.host],
    ...overrides,
  });
}
