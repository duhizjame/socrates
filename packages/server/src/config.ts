import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root; the same from src/ and dist/. */
export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  turnTimeoutMs: number;
  harness: "claude" | "fake";
}

/**
 * Server config from env: `HOST` (default 127.0.0.1; the container sets 0.0.0.0),
 * `PORT` (4747), `DATA_DIR` (<repo>/data), `TURN_TIMEOUT_MS` (5 min), `HARNESS`
 * (`claude` | `fake`).
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const harness = env.HARNESS ?? "claude";
  if (harness !== "claude" && harness !== "fake") {
    throw new Error(`HARNESS must be "claude" or "fake", got "${harness}"`);
  }
  return {
    host: env.HOST || "127.0.0.1",
    port: positiveInt(env, "PORT", 4747),
    dataDir: env.DATA_DIR ? resolve(env.DATA_DIR) : join(REPO_ROOT, "data"),
    turnTimeoutMs: positiveInt(env, "TURN_TIMEOUT_MS", 300_000),
    harness,
  };
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}
