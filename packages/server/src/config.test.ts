import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "./config.js";
import { createServer } from "./server.js";

describe("loadConfig", () => {
  it("has defaults for local development", () => {
    expect(loadConfig({})).toEqual({
      host: "127.0.0.1",
      port: 4747,
      dataDir: join(REPO_ROOT, "data"),
      turnTimeoutMs: 300_000,
      sessionIdleMs: 900_000,
      harness: "claude",
    });
  });

  it("reads PORT, HOST, DATA_DIR, TURN_TIMEOUT_MS, SESSION_IDLE_MS, HARNESS and AGY_MODEL", () => {
    const config = loadConfig({
      PORT: "8080",
      HOST: "0.0.0.0",
      DATA_DIR: "rel/data",
      TURN_TIMEOUT_MS: "1000",
      SESSION_IDLE_MS: "60000",
      HARNESS: "agy",
      AGY_MODEL: "gemini-4-neon-medium",
    });
    expect(config).toEqual({
      host: "0.0.0.0",
      port: 8080,
      dataDir: join(process.cwd(), "rel/data"),
      turnTimeoutMs: 1000,
      sessionIdleMs: 60_000,
      harness: "agy",
      agyModel: "gemini-4-neon-medium",
    });
  });

  it("rejects invalid values with the variable name", () => {
    expect(() => loadConfig({ PORT: "abc" })).toThrow(/PORT/);
    expect(() => loadConfig({ TURN_TIMEOUT_MS: "0" })).toThrow(/TURN_TIMEOUT_MS/);
    expect(() => loadConfig({ SESSION_IDLE_MS: "0" })).toThrow(/SESSION_IDLE_MS/);
    expect(() => loadConfig({ SESSION_IDLE_MS: "-1" })).toThrow(/SESSION_IDLE_MS/);
    expect(() => loadConfig({ SESSION_IDLE_MS: "abc" })).toThrow(/SESSION_IDLE_MS/);
    expect(() => loadConfig({ HARNESS: "codex" })).toThrow(/HARNESS/);
  });
});

describe("createServer", () => {
  it("serves health with the fake harness", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "socrates-main-"));
    const app = await createServer(
      { ...loadConfig({ HARNESS: "fake", DATA_DIR: dataDir }) },
      {
        logger: false,
      },
    );
    try {
      expect((await app.inject("/api/health")).json()).toEqual({
        ok: true,
        harness: "fake",
        version: "fake",
      });
    } finally {
      await app.close();
    }
  });

  it("writes no shared ui-mcp config: the claude harness writes one per session", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "socrates-main-"));
    const app = await createServer(loadConfig({ DATA_DIR: dataDir }), { logger: false });
    await app.close();
    expect(existsSync(join(dataDir, "ui-mcp.json"))).toBe(false);
  });
});
