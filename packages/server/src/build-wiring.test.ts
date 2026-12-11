import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const repoFile = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

/** The repo's `pnpm dev` wiring (a fresh clone has no dist/ yet). */
const scripts = (pkg: string): Record<string, string> =>
  (
    JSON.parse(repoFile(`${pkg}package.json`)) as {
      scripts: Record<string, string>;
    }
  ).scripts;

describe("pnpm dev", () => {
  const root = scripts("");
  const steps = root.dev!.split("&&").map((s) => s.trim());

  it("builds protocol and ui-mcp before any watcher starts", () => {
    // The CLI runs ui-mcp from dist/main.js, which imports protocol's dist at runtime.
    expect(steps.length).toBeGreaterThan(1);
    const prepare = steps[0]!.startsWith("pnpm dev:prepare") ? root["dev:prepare"]! : steps[0]!;
    expect(prepare).toMatch(/--filter @socrates\/protocol/);
    expect(prepare).toMatch(/--filter @socrates\/ui-mcp/);
    expect(prepare).toMatch(/\bbuild\b/);
    expect(prepare).not.toMatch(/--parallel/);
  });

  it("watches ui-mcp (and protocol, which it imports) alongside the server and web", () => {
    const watch = steps.at(-1)!;
    for (const pkg of ["protocol", "ui-mcp", "server", "web"]) {
      expect(watch).toContain(`--filter @socrates/${pkg}`);
    }
    expect(watch).toMatch(/--parallel/);
    expect(scripts("packages/ui-mcp/").dev).toMatch(/tsc -p tsconfig\.build\.json --watch/);
    expect(scripts("packages/protocol/").dev).toMatch(/tsc -p tsconfig\.build\.json --watch/);
  });
});

describe("Dockerfile", () => {
  const dockerfile = repoFile("Dockerfile");
  /** Stages by name, each with its instructions (comments and blank lines dropped). */
  const stages = new Map<string, { from: string; body: string[] }>();
  let current: string[] = [];
  for (const raw of dockerfile.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      current = [];
      stages.set(from[2] ?? `stage${stages.size}`, { from: from[1]!, body: current });
    } else current.push(line);
  }
  const names = [...stages.keys()];
  /** A stage's instructions including those of the stages it is built FROM. */
  const lineage = (name: string): string[] => {
    const stage = stages.get(name);
    return stage ? [...lineage(stage.from), ...stage.body] : [];
  };

  it("installs pnpm once, in the shared base stage", () => {
    const installs = dockerfile.match(/npm install -g pnpm@/g) ?? [];
    expect(installs).toHaveLength(1);
    expect(stages.get("base")!.body.join("\n")).toMatch(/npm install -g pnpm@/);
    expect(stages.get("builder")!.from).toBe("base");
    expect(stages.get("prod-deps")!.from).toBe("base");
  });

  it("keeps test fixtures out of the default (production) image", () => {
    expect(lineage(names.at(-1)!).some((l) => /COPY\s+(--\S+\s+)*fixtures/.test(l))).toBe(false);
    expect(lineage(names.at(-1)!).some((l) => /HARNESS=fake/.test(l))).toBe(false);
  });

  it("offers a separate fake-harness target that does ship them", () => {
    const fake = lineage("fake");
    expect(fake.some((l) => /COPY\s+(--\S+\s+)*fixtures/.test(l))).toBe(true);
    expect(fake.some((l) => /HARNESS=fake/.test(l))).toBe(true);
  });

  it("probes /api/health on loopback in a HEALTHCHECK", () => {
    const check = lineage(names.at(-1)!).join("\n");
    expect(check).toMatch(/HEALTHCHECK[\s\S]*127\.0\.0\.1[\s\S]*\/api\/health/);
  });

  it("prepares /home/node/.claude for compose's claude-state volume and read-only skills", () => {
    const compose = repoFile("compose.yaml");
    expect(compose).toMatch(/claude-state:\/home\/node\/\.claude\b/);
    expect(compose).toMatch(/\/home\/node\/\.claude\/skills:ro/);
    const runtime = lineage(names.at(-1)!).join("\n");
    expect(runtime).toMatch(/mkdir -p[^\n]*\/home\/node\/\.claude/);
    expect(runtime).toMatch(/chown -R node:node[^\n]*\/home\/node\/\.claude/);
    expect(runtime).toMatch(/^USER node$/m);
  });
});
