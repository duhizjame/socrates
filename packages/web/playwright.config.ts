import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

/** The real server on FakeHarness (recorded turns), serving the built UI, on fresh data. */
const PORT = Number(process.env.E2E_PORT ?? 4848);
const dataDir = mkdtempSync(join(tmpdir(), "socrates-e2e-"));

export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? "line" : "list",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "pnpm --filter @socrates/server exec tsx --conditions=source src/main.ts",
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    env: { HARNESS: "fake", PORT: String(PORT), DATA_DIR: dataDir },
    stdout: "ignore",
    stderr: "pipe",
  },
});
