import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TutorEvent } from "@socrates/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { AgyCliAdapter, type HarnessAdapter, type TurnOptions } from "./index.js";

const FAKE_AGY = fileURLToPath(new URL("../../test/fake-agy.mjs", import.meta.url));
const SYSTEM_PROMPT = fileURLToPath(new URL("../../../../prompt/ui-protocol.md", import.meta.url));

const adapters: AgyCliAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((a) => a.close()));
});

function adapter(
  env: Record<string, string>,
  opts: { timeoutMs?: number; idleMs?: number; model?: string } = {},
) {
  const a = new AgyCliAdapter({
    bin: FAKE_AGY,
    systemPromptPath: SYSTEM_PROMPT,
    timeoutMs: opts.timeoutMs ?? 10_000,
    idleMs: opts.idleMs ?? 60_000,
    model: opts.model,
    env: { ...process.env, ...env },
    log: () => {},
  });
  adapters.push(a);
  return a;
}

function turn(overrides: Partial<TurnOptions> = {}): TurnOptions {
  return {
    sessionId: "11111111-1111-4111-8111-111111111111",
    cwd: mkdtempSync(join(tmpdir(), "socrates-agy-turn-")),
    stateDir: join(mkdtempSync(join(tmpdir(), "socrates-agy-state-")), "harness"),
    input: "Teach me SQL",
    isFirst: true,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collect(h: HarnessAdapter, opts: TurnOptions): Promise<TutorEvent[]> {
  const events: TutorEvent[] = [];
  for await (const e of h.runTurn(opts)) events.push(e);
  return events;
}

const types = (events: TutorEvent[]) =>
  events.filter((e) => e.type !== "text-delta").map((e) => e.type);

describe("AgyCliAdapter", () => {
  it("stages the workspace plugin, streams events, and persists conversation id for resume", async () => {
    const argvFile = join(mkdtempSync(join(tmpdir(), "socrates-agy-argv-")), "argv.json");
    const first = turn();
    const events = await collect(
      adapter({ FAKE_AGY_ARGV: argvFile, FAKE_AGY_CONV_ID: "agy-abc-123" }),
      first,
    );
    expect(types(events)).toEqual(["text", "question", "turn-end"]);

    // Plugin staged into the session's work dir.
    const pluginDir = join(first.cwd, ".agents", "plugins", "socrates-ui");
    expect(existsSync(join(pluginDir, "plugin.json"))).toBe(true);
    expect(existsSync(join(pluginDir, "mcp_config.json"))).toBe(true);
    const mcpArgs = (
      JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8")) as {
        mcpServers: { ui: { args: string[] } };
      }
    ).mcpServers.ui.args;
    expect(mcpArgs[mcpArgs.indexOf("--tutor-dir") + 1]).toBe(join(first.cwd, "tutor-data"));
    const rules = readFileSync(join(pluginDir, "rules", "AGENTS.md"), "utf8");
    expect(rules).toContain("socrates-ui_ui");
    expect(rules).toContain("`ask_question`");
    expect(rules).toContain("`create_tutor_file`");
    expect(rules).not.toContain("mcp__ui__");
    expect(rules).not.toContain("{{");

    // Adapter state lives in the session's state dir, not in the tutor's work dir.
    expect(readdirSync(first.cwd).filter((f) => f.startsWith(".socrates"))).toEqual([]);
    expect(readdirSync(first.stateDir)).toContain("agy-conversation");

    // First turn has no -p or --resume, uses --input-format stream-json, --dangerously-skip-permissions, allows Read/UI MCP, denies shell, writes and edits.
    const firstArgv = JSON.parse(readFileSync(argvFile, "utf8")) as { args: string[]; cwd: string };
    expect(firstArgv.args).not.toContain("-p");
    expect(firstArgv.args[firstArgv.args.indexOf("--input-format") + 1]).toBe("stream-json");
    expect(firstArgv.args[firstArgv.args.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(firstArgv.args).toContain("--dangerously-skip-permissions");
    expect(firstArgv.args).not.toContain("--mode");
    expect(firstArgv.args).not.toContain("--resume");
    const settings = JSON.parse(firstArgv.args[firstArgv.args.indexOf("--settings") + 1]!) as {
      permissions: { allow: string[]; deny: string[] };
    };
    expect(settings.permissions.allow).toEqual(["read_file(*)", "mcp(socrates-ui_ui/*)"]);
    expect(settings.permissions.deny).toEqual(["command(*)", "write_file(*)", "edit_file(*)"]);

    // Second turn resumes the saved agy conversation id and forwards contextDir + model.
    const second = turn({
      cwd: first.cwd,
      stateDir: first.stateDir,
      isFirst: false,
      contextDir: "/tmp/ref-repo",
    });
    await collect(adapter({ FAKE_AGY_ARGV: argvFile }, { model: "gemini-4-neon-medium" }), second);
    const secondArgv = JSON.parse(readFileSync(argvFile, "utf8")) as { args: string[] };
    expect(secondArgv.args[secondArgv.args.indexOf("--resume") + 1]).toBe("agy-abc-123");
    expect(secondArgv.args[secondArgv.args.indexOf("--add-dir") + 1]).toBe("/tmp/ref-repo");
    expect(secondArgv.args[secondArgv.args.indexOf("--model") + 1]).toBe("gemini-4-neon-medium");
    const secondMcpArgs = (
      JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8")) as {
        mcpServers: { ui: { args: string[] } };
      }
    ).mcpServers.ui.args;
    expect(secondMcpArgs[secondMcpArgs.indexOf("--tutor-dir") + 1]).toBe(
      join("/tmp/ref-repo", "tutor-data"),
    );
  });

  it("recovers full untruncated UI tool payloads from the ui-mcp event log", async () => {
    const events = await collect(adapter({ FAKE_AGY_MODE: "truncated-lesson" }), turn());
    const lesson = events.find((e) => e.type === "lesson");
    expect(lesson).toEqual({
      type: "lesson",
      lesson: { title: "Big Lesson", html: `<div>${"A".repeat(1200)}</div>` },
    });
  });

  it("reuses one warm process across turns and preserves untruncated ui-mcp payloads (AC-1, AC-6)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-agy-warm-"));
    const spawnsFile = join(dir, "spawns.log");
    const stdinFile = join(dir, "stdin.jsonl");
    const h = adapter({
      FAKE_AGY_MODE: "truncated-lesson",
      FAKE_AGY_SPAWNS: spawnsFile,
      FAKE_AGY_STDIN: stdinFile,
    });
    const base = turn();
    const t1 = await collect(h, { ...base, input: "lesson 1", isFirst: true });
    const t2 = await collect(h, { ...base, input: "lesson 2", isFirst: false });

    expect(readFileSync(spawnsFile, "utf8").trim().split("\n")).toHaveLength(1);
    expect(readFileSync(stdinFile, "utf8").trim().split("\n")).toEqual([
      JSON.stringify({ event: "user", message: { role: "user", content: "lesson 1" } }),
      JSON.stringify({ event: "user", message: { role: "user", content: "lesson 2" } }),
    ]);
    expect(t1.find((e) => e.type === "lesson")).toEqual({
      type: "lesson",
      lesson: { title: "Big Lesson", html: `<div>${"A".repeat(1200)}</div>` },
    });
    expect(t2.find((e) => e.type === "lesson")).toEqual({
      type: "lesson",
      lesson: { title: "Big Lesson 2", html: `<div>${"D".repeat(1200)}</div>` },
    });
    // Event log was not truncated on turn 2: both logged entries remain.
    const logLines = readFileSync(join(base.stateDir, "agy-ui-events.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(logLines).toHaveLength(2);
  });

  it("evicts idle warm process after idleMs and respawns with --resume (AC-2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-agy-idle-"));
    const argvFile = join(dir, "argv.json");
    const spawnsFile = join(dir, "spawns.log");
    const h = adapter(
      { FAKE_AGY_ARGV: argvFile, FAKE_AGY_SPAWNS: spawnsFile, FAKE_AGY_CONV_ID: "agy-idle-1" },
      { idleMs: 80 },
    );
    const base = turn();
    await collect(h, { ...base, isFirst: true });
    const pid1 = JSON.parse(readFileSync(argvFile, "utf8")).pid as number;

    await new Promise((r) => setTimeout(r, 200));
    await collect(h, { ...base, isFirst: false, input: "after idle" });

    expect(readFileSync(spawnsFile, "utf8").trim().split("\n")).toHaveLength(2);
    const { args, pid } = JSON.parse(readFileSync(argvFile, "utf8")) as {
      args: string[];
      pid: number;
    };
    expect(pid).not.toBe(pid1);
    expect(args[args.indexOf("--resume") + 1]).toBe("agy-idle-1");
  });

  it("recovers with --resume when a warm process dies between turns (AC-4)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-agy-dead-"));
    const argvFile = join(dir, "argv.json");
    const spawnsFile = join(dir, "spawns.log");
    const h = adapter({
      FAKE_AGY_ARGV: argvFile,
      FAKE_AGY_SPAWNS: spawnsFile,
      FAKE_AGY_CONV_ID: "agy-dead-1",
    });
    const base = turn();
    await collect(h, { ...base, isFirst: true });
    const pid1 = JSON.parse(readFileSync(argvFile, "utf8")).pid as number;
    process.kill(pid1, "SIGKILL");
    await new Promise((r) => setTimeout(r, 50));

    const t2 = await collect(h, { ...base, isFirst: false, input: "after crash" });
    expect(types(t2)).toEqual(["text", "question", "turn-end"]);
    expect(readFileSync(spawnsFile, "utf8").trim().split("\n")).toHaveLength(2);
    const { args } = JSON.parse(readFileSync(argvFile, "utf8")) as { args: string[] };
    expect(args[args.indexOf("--resume") + 1]).toBe("agy-dead-1");
  });

  it("pairs each UI call with its own logged payload when a call is retried", async () => {
    for (const mode of ["retry-lesson", "retry-lesson-unlogged"]) {
      const events = await collect(adapter({ FAKE_AGY_MODE: mode }), turn());
      const lessons = events.filter((e) => e.type === "lesson");
      expect(lessons, mode).toEqual([
        {
          type: "lesson",
          lesson: { title: "Retried", html: `<section>${"C".repeat(1500)}</section>` },
        },
      ]);
    }
  });

  it("resumes and moves the state of sessions stored in the work dir", async () => {
    const argvFile = join(mkdtempSync(join(tmpdir(), "socrates-agy-argv-")), "argv.json");
    const legacy = turn({ isFirst: false });
    writeFileSync(join(legacy.cwd, ".socrates-agy-conversation"), "agy-legacy-7\n");
    writeFileSync(join(legacy.cwd, ".socrates-ui-events.jsonl"), "");
    await collect(adapter({ FAKE_AGY_ARGV: argvFile }), legacy);
    const { args } = JSON.parse(readFileSync(argvFile, "utf8")) as { args: string[] };
    expect(args[args.indexOf("--resume") + 1]).toBe("agy-legacy-7");
    expect(readdirSync(legacy.cwd).filter((f) => f.startsWith(".socrates"))).toEqual([]);
    // The fake agy reported its own conversation id, which replaces the migrated one.
    expect(readFileSync(join(legacy.stateDir, "agy-conversation"), "utf8").trim()).toBe(
      "agy-conv-1",
    );
  });

  it("reports non-zero exit, error results, silent exits, timeouts, and aborts", async () => {
    const failed = await collect(adapter({ FAKE_AGY_MODE: "fail" }), turn());
    expect(failed.at(-1)).toMatchObject({ type: "error", message: "agy exited with code 3" });

    const errRes = await collect(adapter({ FAKE_AGY_MODE: "error-result" }), turn());
    expect(errRes).toEqual([{ type: "error", message: "quota exceeded" }]);

    const silent = await collect(adapter({ FAKE_AGY_MODE: "silent" }), turn());
    expect(silent).toEqual([{ type: "error", message: "agy exited without a result" }]);

    const timedOut = await collect(adapter({ FAKE_AGY_MODE: "hang" }, { timeoutMs: 250 }), turn());
    expect(timedOut.at(-1)).toEqual({ type: "error", message: "turn timed out after 0.25s" });

    const controller = new AbortController();
    const aborted: TutorEvent[] = [];
    for await (const e of adapter({ FAKE_AGY_MODE: "hang" }).runTurn(
      turn({ signal: controller.signal }),
    )) {
      aborted.push(e);
      if (e.type === "text-delta") controller.abort();
    }
    expect(aborted.at(-1)).toEqual({ type: "error", message: "cancelled" });
  });

  it("reports health for logged-in, logged-out, and missing binaries", async () => {
    expect(await adapter({}).health()).toEqual({ ok: true, harness: "agy", version: "1.5.28" });

    const loggedOut = await adapter({ FAKE_AGY_LOGGED_IN: "false" }).health();
    expect(loggedOut.ok).toBe(false);
    expect(loggedOut.reason).toBe("logged-out");
    expect(loggedOut.harness).toBe("agy");
    expect(loggedOut.version).toBe("1.5.28");
    expect(loggedOut.message).toMatch(/agy login/);

    const missing = await new AgyCliAdapter({
      bin: "/no/such/agy",
      systemPromptPath: SYSTEM_PROMPT,
      timeoutMs: 1000,
    }).health();
    expect(missing).toEqual({
      ok: false,
      harness: "agy",
      reason: "not-found",
      message: "agy CLI not found: /no/such/agy",
    });
  });
});
