import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TutorEvent } from "@socrates/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeCliAdapter, FakeHarness, type HarnessAdapter, type TurnOptions } from "./index.js";

const FAKE_CLAUDE = fileURLToPath(new URL("../../test/fake-claude.mjs", import.meta.url));
const fixture = (name: string) =>
  fileURLToPath(new URL(`../../../../fixtures/${name}.jsonl`, import.meta.url));

const MCP_CONFIG_DIR = mkdtempSync(join(tmpdir(), "socrates-mcp-"));
const SYSTEM_PROMPT = fileURLToPath(new URL("../../../../prompt/ui-protocol.md", import.meta.url));

const adapters: ClaudeCliAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((a) => a.close()));
});

function adapter(env: Record<string, string>, timeoutMs = 10_000, idleMs = 60_000) {
  const a = new ClaudeCliAdapter({
    bin: FAKE_CLAUDE,
    mcpConfigDir: MCP_CONFIG_DIR,
    systemPromptPath: SYSTEM_PROMPT,
    timeoutMs,
    idleMs,
    env: { ...process.env, ...env },
    log: () => {},
  });
  adapters.push(a);
  return a;
}

function turn(overrides: Partial<TurnOptions> = {}): TurnOptions {
  return {
    sessionId: "11111111-1111-4111-8111-111111111111",
    cwd: mkdtempSync(join(tmpdir(), "socrates-turn-")),
    stateDir: mkdtempSync(join(tmpdir(), "socrates-state-")),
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

describe("ClaudeCliAdapter", () => {
  it("streams parsed events from a successful turn, with production argv and cwd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-argv-"));
    const argvFile = join(dir, "argv.json");
    const stdinFile = join(dir, "stdin.jsonl");
    const opts = turn();
    const events = await collect(
      adapter({
        FAKE_CLAUDE_FIXTURE: fixture("diagnostic-first-turn"),
        FAKE_CLAUDE_ARGV: argvFile,
        FAKE_CLAUDE_STDIN: stdinFile,
      }),
      opts,
    );
    expect(types(events)).toEqual(["tool-activity", "question", "text", "turn-end"]);

    const { args, cwd } = JSON.parse(readFileSync(argvFile, "utf8"));
    expect(args.slice(0, 5)).toEqual([
      "-p",
      "--input-format",
      "stream-json",
      "--session-id",
      opts.sessionId,
    ]);
    expect(args).toContain("--strict-mcp-config");
    const mcpConfigPath = args[args.indexOf("--mcp-config") + 1];
    expect(mcpConfigPath).toBe(join(MCP_CONFIG_DIR, `${opts.sessionId}.json`));
    expect(cwd).toMatch(/socrates-turn-/);

    const stdinLines = readFileSync(stdinFile, "utf8").trim().split("\n");
    expect(stdinLines).toEqual([
      JSON.stringify({ type: "user", message: { role: "user", content: "Teach me SQL" } }),
    ]);

    // The appended protocol names the tools as claude shows them, with no template left.
    const prompt = readFileSync(args[args.indexOf("--append-system-prompt-file") + 1], "utf8");
    expect(prompt).toContain("`mcp__ui__ask_question`");
    expect(prompt).toContain("`mcp__ui__create_tutor_file`");
    expect(prompt).not.toContain("{{");
  });

  it("reuses one warm process across consecutive turns (AC-1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-warm-"));
    const spawnsFile = join(dir, "spawns.log");
    const stdinFile = join(dir, "stdin.jsonl");
    const h = adapter({
      FAKE_CLAUDE_FIXTURES: [fixture("diagnostic-first-turn"), fixture("answer-plain")].join(","),
      FAKE_CLAUDE_SPAWNS: spawnsFile,
      FAKE_CLAUDE_STDIN: stdinFile,
    });
    const base = turn();
    const t1 = await collect(h, { ...base, input: "first turn", isFirst: true });
    const t2 = await collect(h, { ...base, input: "second turn", isFirst: false });

    expect(types(t1)).toEqual(["tool-activity", "question", "text", "turn-end"]);
    expect(types(t2)).toEqual(["text", "question", "text", "turn-end"]);
    expect(readFileSync(spawnsFile, "utf8").trim().split("\n")).toHaveLength(1);
    expect(readFileSync(stdinFile, "utf8").trim().split("\n")).toEqual([
      JSON.stringify({ type: "user", message: { role: "user", content: "first turn" } }),
      JSON.stringify({ type: "user", message: { role: "user", content: "second turn" } }),
    ]);
  });

  it("evicts idle warm process after idleMs and respawns with --resume (AC-2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-idle-"));
    const argvFile = join(dir, "argv.json");
    const spawnsFile = join(dir, "spawns.log");
    const h = adapter(
      {
        FAKE_CLAUDE_FIXTURE: fixture("answer-plain"),
        FAKE_CLAUDE_ARGV: argvFile,
        FAKE_CLAUDE_SPAWNS: spawnsFile,
      },
      10_000,
      80,
    );
    const base = turn();
    await collect(h, { ...base, isFirst: true });
    const pid1 = JSON.parse(readFileSync(argvFile, "utf8")).pid as number;

    await new Promise((r) => setTimeout(r, 200));
    await collect(h, { ...base, isFirst: false, input: "after idle" });

    const spawns = readFileSync(spawnsFile, "utf8").trim().split("\n");
    expect(spawns).toHaveLength(2);
    const { args, pid } = JSON.parse(readFileSync(argvFile, "utf8")) as {
      args: string[];
      pid: number;
    };
    expect(pid).not.toBe(pid1);
    expect(args.slice(3, 5)).toEqual(["--resume", base.sessionId]);
  });

  it("recovers with --resume if a warm process dies between turns (AC-4)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-dead-"));
    const argvFile = join(dir, "argv.json");
    const spawnsFile = join(dir, "spawns.log");
    const h = adapter({
      FAKE_CLAUDE_FIXTURE: fixture("answer-plain"),
      FAKE_CLAUDE_ARGV: argvFile,
      FAKE_CLAUDE_SPAWNS: spawnsFile,
    });
    const base = turn();
    await collect(h, { ...base, isFirst: true });
    const pid1 = JSON.parse(readFileSync(argvFile, "utf8")).pid as number;
    process.kill(pid1, "SIGKILL");
    await new Promise((r) => setTimeout(r, 50));

    const t2 = await collect(h, { ...base, isFirst: false, input: "after crash" });
    expect(types(t2)).toEqual(["text", "question", "text", "turn-end"]);
    expect(readFileSync(spawnsFile, "utf8").trim().split("\n")).toHaveLength(2);
    const { args } = JSON.parse(readFileSync(argvFile, "utf8")) as { args: string[] };
    expect(args.slice(3, 5)).toEqual(["--resume", base.sessionId]);
  });

  it("writes a per-session MCP config whose tutor dir is <workDir>/tutor-data", async () => {
    const opts = turn();
    await collect(adapter({ FAKE_CLAUDE_FIXTURE: fixture("answer-plain") }), opts);
    const config = JSON.parse(
      readFileSync(join(MCP_CONFIG_DIR, `${opts.sessionId}.json`), "utf8"),
    ) as { mcpServers: { ui: { args: string[] } } };
    const args = config.mcpServers.ui.args;
    expect(args[args.indexOf("--tutor-dir") + 1]).toBe(join(opts.cwd, "tutor-data"));
  });

  it("puts the tutor dir under contextDir when one is set", async () => {
    const opts = turn({ sessionId: "22222222-2222-4222-8222-222222222222", contextDir: "/ref" });
    await collect(adapter({ FAKE_CLAUDE_FIXTURE: fixture("answer-plain") }), opts);
    const config = JSON.parse(
      readFileSync(join(MCP_CONFIG_DIR, `${opts.sessionId}.json`), "utf8"),
    ) as { mcpServers: { ui: { args: string[] } } };
    const args = config.mcpServers.ui.args;
    expect(args[args.indexOf("--tutor-dir") + 1]).toBe(join("/ref", "tutor-data"));
  });

  it("resumes the session on later turns", async () => {
    const argvFile = join(mkdtempSync(join(tmpdir(), "socrates-argv-")), "argv.json");
    const opts = turn({ isFirst: false });
    await collect(
      adapter({ FAKE_CLAUDE_FIXTURE: fixture("answer-plain"), FAKE_CLAUDE_ARGV: argvFile }),
      opts,
    );
    const { args } = JSON.parse(readFileSync(argvFile, "utf8"));
    expect(args.slice(3, 5)).toEqual(["--resume", opts.sessionId]);
    expect(args).not.toContain("--add-dir");
  });

  it("passes --add-dir when contextDir is set", async () => {
    const argvFile = join(mkdtempSync(join(tmpdir(), "socrates-argv-")), "argv.json");
    const opts = turn({ contextDir: "/tmp/reference-repo" });
    await collect(
      adapter({ FAKE_CLAUDE_FIXTURE: fixture("answer-plain"), FAKE_CLAUDE_ARGV: argvFile }),
      opts,
    );
    const { args } = JSON.parse(readFileSync(argvFile, "utf8"));
    expect(args[args.indexOf("--add-dir") + 1]).toBe("/tmp/reference-repo");
  });

  it("reports a non-zero exit as an error with the last 20 stderr lines", async () => {
    const events = await collect(adapter({ FAKE_CLAUDE_MODE: "fail" }), turn());
    expect(events[0]).toEqual({ type: "text-delta", text: "partial" });
    const error = events.at(-1);
    expect(error).toMatchObject({ type: "error", message: "claude exited with code 3" });
    const detail = error?.type === "error" ? (error.detail ?? "") : "";
    expect(detail.split("\n")).toHaveLength(20);
    expect(detail).toMatch(/^stderr line 11\n/);
    expect(detail).toMatch(/stderr line 30$/);
  });

  it("does not add a second error when the stream already reported one", async () => {
    const events = await collect(adapter({ FAKE_CLAUDE_MODE: "error-result" }), turn());
    expect(events).toEqual([
      { type: "error", message: "API overloaded", detail: "error_during_execution" },
    ]);
  });

  it("reports a clean exit without a result as an error", async () => {
    const events = await collect(adapter({ FAKE_CLAUDE_MODE: "silent" }), turn());
    expect(events).toEqual([{ type: "error", message: "claude exited without a result" }]);
  });

  it("kills the process on timeout", async () => {
    const started = Date.now();
    const events = await collect(adapter({ FAKE_CLAUDE_MODE: "hang" }, 300), turn());
    expect(events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringMatching(/timed out/),
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("kills the process when aborted", async () => {
    const controller = new AbortController();
    const events: TutorEvent[] = [];
    for await (const e of adapter({ FAKE_CLAUDE_MODE: "hang" }).runTurn(
      turn({ signal: controller.signal }),
    )) {
      events.push(e);
      if (e.type === "text-delta") controller.abort();
    }
    expect(events.at(-1)).toEqual({ type: "error", message: "cancelled" });
  });

  describe("a CLI that spawned a background process and hangs", () => {
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const setup = () => {
      const pidFile = join(mkdtempSync(join(tmpdir(), "socrates-pid-")), "child.pid");
      const env = { FAKE_CLAUDE_MODE: "hang-with-child", FAKE_CLAUDE_CHILD_PID: pidFile };
      const childPid = () => Number(readFileSync(pidFile, "utf8"));
      return { env, childPid };
    };
    const gone = async (pid: number) => {
      for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
      return !alive(pid);
    };

    it("terminates the CLI and its child on timeout", async () => {
      const { env, childPid } = setup();
      const events = await collect(adapter(env, 500), turn());
      expect(events.at(-1)).toMatchObject({
        type: "error",
        message: expect.stringMatching(/timed out/),
      });
      expect(await gone(childPid())).toBe(true);
    });

    it("terminates the CLI and its child on cancel", async () => {
      const { env, childPid } = setup();
      const controller = new AbortController();
      const events: TutorEvent[] = [];
      for await (const e of adapter(env).runTurn(turn({ signal: controller.signal }))) {
        events.push(e);
        if (e.type === "text-delta") controller.abort();
      }
      expect(events.at(-1)).toEqual({ type: "error", message: "cancelled" });
      expect(await gone(childPid())).toBe(true);
    });
  });

  it("reports a missing executable", async () => {
    const h = new ClaudeCliAdapter({
      bin: "/nonexistent/claude",
      mcpConfigDir: MCP_CONFIG_DIR,
      systemPromptPath: SYSTEM_PROMPT,
      timeoutMs: 1000,
      log: () => {},
    });
    expect(await collect(h, turn())).toEqual([
      { type: "error", message: "claude CLI not found: /nonexistent/claude" },
    ]);
    expect(await h.health()).toMatchObject({
      ok: false,
      reason: "not-found",
      message: expect.stringMatching(/not found/),
    });
  });

  it("health reports version and login state without leaking account details", async () => {
    expect(await adapter({}).health()).toEqual({ ok: true, harness: "claude", version: "9.9.9" });
    const loggedOut = await adapter({ FAKE_CLAUDE_LOGGED_IN: "false" }).health();
    expect(loggedOut).toMatchObject({
      ok: false,
      harness: "claude",
      version: "9.9.9",
      reason: "logged-out",
    });
    expect(loggedOut.message).toMatch(/login/i);
    expect(loggedOut.message).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(loggedOut.message).toContain("claude setup-token");
    expect(loggedOut.message).toContain(".env");
    expect(JSON.stringify(loggedOut)).not.toContain("example.com");
  });
});

describe("FakeHarness", () => {
  it("replays fixtures in order, repeating the last one", async () => {
    const h = new FakeHarness([fixture("diagnostic-first-turn"), fixture("answer-plain")]);
    const first = await collect(h, turn());
    const second = await collect(h, turn({ isFirst: false }));
    const third = await collect(h, turn({ isFirst: false }));
    expect(types(first)).toEqual(["tool-activity", "question", "text", "turn-end"]);
    expect(types(second)).toEqual(types(third));
    expect(h.calls.map((c) => c.isFirst)).toEqual([true, false, false]);
  });

  it("keeps a fixture cursor per session", async () => {
    const h = new FakeHarness([fixture("diagnostic-first-turn"), fixture("answer-plain")]);
    const s1 = "11111111-1111-4111-8111-111111111111";
    const s2 = "22222222-2222-4222-8222-222222222222";
    const s1first = await collect(h, turn({ sessionId: s1 }));
    const s1second = await collect(h, turn({ sessionId: s1, isFirst: false }));
    const s2first = await collect(h, turn({ sessionId: s2 }));
    const s1third = await collect(h, turn({ sessionId: s1, isFirst: false }));
    expect(types(s2first)).toEqual(types(s1first));
    expect(types(s2first)).not.toEqual(types(s1second));
    expect(types(s1third)).toEqual(types(s1second));
  });

  it("stops with a cancelled error when aborted", async () => {
    const controller = new AbortController();
    const h = new FakeHarness([fixture("diagnostic-first-turn")]);
    const events: TutorEvent[] = [];
    for await (const e of h.runTurn(turn({ signal: controller.signal }))) {
      events.push(e);
      if (e.type === "text-delta") controller.abort();
    }
    expect(events.at(-1)).toEqual({ type: "error", message: "cancelled" });
    expect(events.some((e) => e.type === "turn-end")).toBe(false);
  });

  it("is always healthy", async () => {
    expect(await new FakeHarness([]).health()).toEqual({
      ok: true,
      harness: "fake",
      version: "fake",
    });
  });
});
