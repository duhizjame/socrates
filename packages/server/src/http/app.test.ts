import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DueItem,
  SessionDetail,
  SessionMeta,
  SessionSummary,
  Skill,
  ServerMessage,
  TutorEvent,
} from "@socrates/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { FakeHarness, type HarnessAdapter } from "../harness/index.js";
import { Store } from "../store/store.js";
import { buildApp } from "./app.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../../../../fixtures/${name}.jsonl`, import.meta.url));

const NOW = new Date("2026-12-10T12:00:00.000Z");
let clock = NOW;

/** A temp dir outside `/var` (macOS's `tmpdir()` lives in `/var/folders`, a blocked contextDir). */
const scratchDir = (prefix: string) =>
  mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), prefix));

let store: Store;
let harness: FakeHarness;
let app: FastifyInstance;

async function start(fixtures: string[], lineDelayMs = 0) {
  store = new Store(mkdtempSync(join(tmpdir(), "socrates-http-")), () => {});
  harness = new FakeHarness(fixtures.map(fixture), { lineDelayMs });
  app = await buildApp({ store, harness, now: () => clock, logger: false });
  await app.ready();
}

beforeEach(() => {
  clock = NOW;
  return start(["diagnostic-first-turn", "diagnostic-complete-skill-map"]);
});
afterEach(() => app.close());

async function createSession(): Promise<SessionMeta> {
  const res = await app.inject({
    method: "POST",
    url: "/api/sessions",
    payload: { topic: "SQL", target: 4 },
  });
  expect(res.statusCode).toBe(201);
  return res.json<SessionMeta>();
}

async function getSession(id: string): Promise<SessionDetail> {
  return (await app.inject(`/api/sessions/${id}`)).json<SessionDetail>();
}

/** A ws client that records every server message. */
async function connect() {
  const ws: WebSocket = await app.injectWS("/api/ws");
  const messages: ServerMessage[] = [];
  const waiters: Array<() => void> = [];
  ws.on("message", (data) => {
    messages.push(JSON.parse(data.toString()) as ServerMessage);
    waiters.forEach((w) => w());
  });
  /** Resolves once a message matching `pred` has arrived. */
  const waitFor = (pred: (m: ServerMessage) => boolean) =>
    new Promise<ServerMessage>((resolve) => {
      const check = () => {
        const found = messages.find(pred);
        if (found) resolve(found);
      };
      waiters.push(check);
      check();
    });
  const send = (msg: unknown) => ws.send(JSON.stringify(msg));
  return { ws, messages, waitFor, send };
}

const isEvent =
  (sessionId: string, type: TutorEvent["type"]) =>
  (m: ServerMessage): boolean =>
    m.type === "event" && m.sessionId === sessionId && m.event.type === type;

const eventTypes = (messages: ServerMessage[], sessionId: string) =>
  messages.flatMap((m) =>
    m.type === "event" && m.sessionId === sessionId && m.event.type !== "text-delta"
      ? [m.event.type]
      : [],
  );

describe("REST routes", () => {
  it("reports harness health", async () => {
    const res = await app.inject("/api/health");
    expect(res.json()).toEqual({ ok: true, harness: "fake", version: "fake" });
  });

  it("caches harness health for 30s, coalescing concurrent checks, unless ?refresh=1", async () => {
    let calls = 0;
    harness.health = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return { ok: true, harness: "fake", version: `v${calls}` };
    };
    const get = async (url = "/api/health") => (await app.inject(url)).json<{ version: string }>();
    const first = await Promise.all(Array.from({ length: 5 }, () => get()));
    expect(first.map((h) => h.version)).toEqual(Array(5).fill("v1"));
    for (let i = 0; i < 10; i++) expect((await get()).version).toBe("v1");
    expect(calls).toBe(1);

    expect((await get("/api/health?refresh=1")).version).toBe("v2");
    clock = new Date(NOW.getTime() + 29_000);
    expect((await get()).version).toBe("v2");
    clock = new Date(NOW.getTime() + 31_000);
    expect((await get()).version).toBe("v3");
    expect(calls).toBe(3);
  });

  it("does not cache a failed health check", async () => {
    let calls = 0;
    harness.health = async () => {
      if (++calls === 1) throw new Error("boom");
      return { ok: true, harness: "fake" };
    };
    expect((await app.inject("/api/health")).statusCode).toBe(500);
    expect((await app.inject("/api/health")).json()).toEqual({ ok: true, harness: "fake" });
  });

  it("creates, lists and loads a session", async () => {
    const meta = await createSession();
    expect(meta).toMatchObject({ topic: "SQL", target: 4, kind: "course", status: "active" });

    const list = (await app.inject("/api/sessions")).json<SessionSummary[]>();
    expect(list).toEqual([{ meta, map: null }]);

    expect(await getSession(meta.id)).toEqual({
      meta,
      map: null,
      events: [],
      nextSeq: 0,
      turnRunning: false,
    });
  });

  it("rejects an invalid new session", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { topic: "", target: 3 },
    });
    expect(res.statusCode).toBe(400);
  });

  it("accepts a valid contextDir and forwards it to the harness", async () => {
    const contextDir = realpathSync(scratchDir("socrates-ctx-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { topic: "Codebase", target: 4, contextDir },
    });
    expect(res.statusCode).toBe(201);
    const meta = res.json<SessionMeta>();
    expect(meta.contextDir).toBe(contextDir);

    const client = await connect();
    client.send({ type: "answer", sessionId: meta.id, text: "Teach me." });
    await client.waitFor(isEvent(meta.id, "turn-end"));
    expect(harness.calls[0]).toMatchObject({ sessionId: meta.id, contextDir });
  });

  it("rejects a nonexistent contextDir", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: {
        topic: "Codebase",
        target: 4,
        contextDir: join(tmpdir(), "definitely-does-not-exist-socrates"),
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain("context folder");
  });

  describe("sensitive contextDir", () => {
    let home: string;
    let guarded: FastifyInstance;

    beforeEach(async () => {
      home = join(scratchDir("socrates-home-"), "home");
      for (const dir of [".ssh/keys", ".claude", ".aws", ".gnupg", ".config/gcloud", "code/app"]) {
        mkdirSync(join(home, dir), { recursive: true });
      }
      guarded = await buildApp({ store, harness, homeDir: home, logger: false });
    });
    afterEach(() => guarded.close());

    const post = (contextDir: string) =>
      guarded.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { topic: "Codebase", target: 4, contextDir },
      });

    it.each([
      "/",
      "/etc",
      "/var",
      "~",
      "~/.ssh",
      "~/.ssh/keys",
      "~/.claude",
      "~/.aws",
      "~/.gnupg",
      "~/.config",
      "~/.config/gcloud",
      "~/..",
    ])("rejects %s with 400", async (contextDir) => {
      const res = await post(contextDir);
      expect(res.statusCode).toBe(400);
      expect(await store.listSessions()).toEqual([]);
    });

    it("rejects a symlink that resolves to ~/.claude", async () => {
      const link = join(scratchDir("socrates-link-"), "innocent");
      symlinkSync(join(home, ".claude"), link);
      const res = await post(link);
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: string }>().error).toMatch(/sensitive/);
    });

    it("accepts an ordinary project folder under home, stored by its real path", async () => {
      const res = await post("~/code/app");
      expect(res.statusCode).toBe(201);
      expect(res.json<SessionMeta>().contextDir).toBe(realpathSync(join(home, "code", "app")));
    });
  });

  it("returns 404 for unknown or malformed session ids", async () => {
    for (const id of ["00000000-0000-4000-8000-000000000000", "..%2Fetc"]) {
      expect((await app.inject(`/api/sessions/${id}`)).statusCode).toBe(404);
    }
  });
});

describe("turn pipeline over ws", () => {
  it("runs create → answer → events persisted and broadcast, with map and review", async () => {
    const meta = await createSession();
    const client = await connect();

    client.send({ type: "answer", sessionId: meta.id, text: "Teach me SQL. Target level 4/5." });
    await client.waitFor(isEvent(meta.id, "turn-end"));

    const firstTurn = ["user-answer", "tool-activity", "question", "text", "turn-end"];
    expect(eventTypes(client.messages, meta.id)).toEqual(firstTurn);
    expect(client.messages.some(isEvent(meta.id, "text-delta"))).toBe(true);

    const afterFirst = await getSession(meta.id);
    expect(afterFirst.events.map((e) => e.type)).toEqual(firstTurn);
    expect(afterFirst.events[0]).toEqual({
      type: "user-answer",
      text: "Teach me SQL. Target level 4/5.",
      at: NOW.toISOString(),
    });
    expect(afterFirst.turnRunning).toBe(false);
    expect(afterFirst.meta.lastActiveAt).toBe(NOW.toISOString());
    expect(harness.calls[0]).toMatchObject({
      sessionId: meta.id,
      cwd: store.workDir(meta.id),
      input: "Teach me SQL. Target level 4/5.",
      isFirst: true,
    });

    // Second turn resumes the conversation and places the learner on the skill map.
    client.send({ type: "answer", sessionId: meta.id, text: "SELECT * FROM t" });
    await waitUntil(() => eventTypes(client.messages, meta.id).filter(isTurnEnd).length === 2);
    expect(harness.calls[1]?.isFirst).toBe(false);

    const detail = await getSession(meta.id);
    const mapEvent = detail.events.find((e) => e.type === "skill-map");
    expect(mapEvent).toBeDefined();
    expect(detail.map).toEqual(mapEvent?.type === "skill-map" ? mapEvent.map : null);
    expect(detail.events.map((e) => e.type)).toEqual(eventTypes(client.messages, meta.id));

    // Every taught skill (level > 0) is scheduled and comes due within 16 days.
    const review = await store.readReview();
    const taught = detail.map?.skills.filter((s) => s.level > 0) ?? [];
    expect(Object.keys(review[meta.id] ?? {})).toEqual(taught.map((s) => s.id));
    expect(Object.values(review[meta.id] ?? {})[0]?.lastTestedAt).toBe(NOW.toISOString());
    clock = new Date(NOW.getTime() + 16 * 86_400_000);
    const due = (await app.inject("/api/review/due")).json<DueItem[]>();
    expect(due.map((d) => d.skillId).sort()).toEqual(taught.map((s) => s.id).sort());
  });

  it("numbers events by their index in events.jsonl and reports nextSeq", async () => {
    const meta = await createSession();
    const client = await connect();
    client.send({ type: "answer", sessionId: meta.id, text: "hi" });
    await client.waitFor(isEvent(meta.id, "turn-end"));

    const detail = await getSession(meta.id);
    expect(detail.nextSeq).toBe(detail.events.length);
    const events = client.messages.flatMap((m) => (m.type === "event" ? [m] : []));
    const stored = events.filter((m) => m.event.type !== "text-delta");
    expect(stored.map((m) => m.seq)).toEqual(detail.events.map((_, i) => i));
    expect(stored.map((m) => m.event)).toEqual(detail.events);
    // A delta carries the seq of the stored event that will complete its block.
    for (const [i, m] of events.entries()) {
      if (m.event.type !== "text-delta") continue;
      const next = events.slice(i + 1).find((n) => n.event.type !== "text-delta");
      expect(m.seq).toBe(next?.seq);
    }
  });

  it("snapshots events, nextSeq and turnRunning consistently while a turn runs", async () => {
    await app.close();
    await start(["diagnostic-first-turn"], 5);
    const meta = await createSession();
    const client = await connect();
    client.send({ type: "answer", sessionId: meta.id, text: "first" });
    await client.waitFor(isEvent(meta.id, "user-answer"));
    const detail = await getSession(meta.id);
    expect(detail.turnRunning).toBe(true);
    expect(detail.nextSeq).toBe(detail.events.length);
    await client.waitFor(isEvent(meta.id, "turn-end"));
    const after = await getSession(meta.id);
    expect(after).toMatchObject({ turnRunning: false, nextSeq: after.events.length });
  });

  it("broadcasts to every connected client", async () => {
    const meta = await createSession();
    const a = await connect();
    const b = await connect();
    a.send({ type: "answer", sessionId: meta.id, text: "hi" });
    await Promise.all([
      a.waitFor(isEvent(meta.id, "turn-end")),
      b.waitFor(isEvent(meta.id, "turn-end")),
    ]);
    expect(eventTypes(b.messages, meta.id)).toEqual(eventTypes(a.messages, meta.id));
  });

  it("rejects a second answer while a turn is running", async () => {
    await app.close();
    await start(["diagnostic-first-turn"], 5);
    const meta = await createSession();
    const client = await connect();

    client.send({ type: "answer", sessionId: meta.id, text: "first" });
    await client.waitFor(isEvent(meta.id, "user-answer"));
    expect((await getSession(meta.id)).turnRunning).toBe(true);

    client.send({ type: "answer", sessionId: meta.id, text: "second" });
    const rejected = await client.waitFor((m) => m.type === "rejected");
    expect(rejected).toEqual({
      type: "rejected",
      sessionId: meta.id,
      reason: "a turn is already running",
    });

    await client.waitFor(isEvent(meta.id, "turn-end"));
    const answers = (await getSession(meta.id)).events.filter((e) => e.type === "user-answer");
    expect(answers).toHaveLength(1);
    expect(harness.calls).toHaveLength(1);
  });

  it("rejects answers for unknown sessions and invalid client messages", async () => {
    const client = await connect();
    const sessionId = "00000000-0000-4000-8000-000000000000";
    client.ws.send("not json");
    await client.waitFor((m) => m.type === "rejected");
    client.send({ type: "answer", text: "no session id" });
    client.send({ type: "answer", sessionId, text: "   " });
    client.send({ type: "answer", sessionId, text: "hi" });
    await waitUntil(() => client.messages.length === 4);
    expect(client.messages).toEqual([
      { type: "rejected", reason: expect.stringMatching(/^invalid message/) },
      { type: "rejected", reason: expect.stringMatching(/^invalid message/) },
      { type: "rejected", sessionId, reason: expect.stringMatching(/^invalid message/) },
      { type: "rejected", sessionId, reason: "unknown session" },
    ]);
    expect(harness.calls).toHaveLength(0);
  });

  it("cancels a running turn and releases the lock", async () => {
    await app.close();
    await start(["diagnostic-first-turn", "answer-plain"], 5);
    const meta = await createSession();
    const client = await connect();

    client.send({ type: "answer", sessionId: meta.id, text: "first" });
    await client.waitFor(isEvent(meta.id, "text-delta"));
    client.send({ type: "cancel", sessionId: meta.id });
    await client.waitFor(isEvent(meta.id, "error"));

    const detail = await getSession(meta.id);
    expect(detail.turnRunning).toBe(false);
    expect(detail.events.at(-1)).toEqual({ type: "error", message: "cancelled" });
    expect(detail.events.some((e) => e.type === "turn-end")).toBe(false);

    // The lock is free again: the next answer starts a new turn.
    client.send({ type: "answer", sessionId: meta.id, text: "again" });
    await client.waitFor(isEvent(meta.id, "turn-end"));
    expect(harness.calls).toHaveLength(2);
  });

  it("stops a running turn on shutdown without recording it as a learner cancel", async () => {
    await app.close();
    await start(["diagnostic-first-turn"], 50); // long enough to outlast the ws close grace
    const meta = await createSession();
    const client = await connect();
    client.send({ type: "answer", sessionId: meta.id, text: "first" });
    await client.waitFor(isEvent(meta.id, "tool-activity"));
    await app.close();

    const events = await store.readEvents(meta.id);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.some((e) => e.type === "turn-end")).toBe(false);
    // The interrupted conversation still counts as started for the next run.
    expect((await store.getMeta(meta.id))?.cliStarted).toBe(true);
    // afterEach closes again: give it a fresh app.
    await start([]);
  });

  it("calls harness.close() on shutdown after running turns finish", async () => {
    await app.close();
    store = new Store(mkdtempSync(join(tmpdir(), "socrates-http-")), () => {});
    const events: string[] = [];
    const tracked: HarnessAdapter = {
      async *runTurn({ signal }) {
        events.push("turn-start");
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        events.push("turn-aborted");
        yield { type: "error", message: "cancelled" };
      },
      health: async () => ({ ok: true }),
      close: async () => {
        events.push("harness-close");
      },
    };
    app = await buildApp({ store, harness: tracked, now: () => clock, logger: false });
    await app.ready();
    const meta = await createSession();
    const client = await connect();
    client.send({ type: "answer", sessionId: meta.id, text: "first" });
    await new Promise((r) => setTimeout(r, 20));
    await app.close();
    expect(events).toEqual(["turn-start", "turn-aborted", "harness-close"]);
    await start([]);
  });

  it("accepts the next answer as soon as turn-end arrives, even while the process exits", async () => {
    await app.close();
    store = new Store(mkdtempSync(join(tmpdir(), "socrates-http-")), () => {});
    const slowExit: HarnessAdapter = {
      async *runTurn() {
        yield { type: "turn-end" };
        await new Promise((r) => setTimeout(r, 200)); // the CLI is still shutting down
      },
      health: async () => ({ ok: true }),
    };
    app = await buildApp({ store, harness: slowExit, logger: false });
    const meta = await createSession();
    const client = await connect();

    client.send({ type: "answer", sessionId: meta.id, text: "first" });
    await client.waitFor(isEvent(meta.id, "turn-end"));
    client.send({ type: "answer", sessionId: meta.id, text: "second" });
    await waitUntil(() => eventTypes(client.messages, meta.id).filter(isTurnEnd).length === 2);
    expect(client.messages.some((m) => m.type === "rejected")).toBe(false);
  });

  it("emits an error event when the harness throws", async () => {
    await app.close();
    await start([]);
    const meta = await createSession();
    const client = await connect();
    client.send({ type: "answer", sessionId: meta.id, text: "hi" });
    const error = await client.waitFor(isEvent(meta.id, "error"));
    expect(error).toMatchObject({ event: { message: "FakeHarness has no fixtures" } });
    expect((await getSession(meta.id)).events.map((e) => e.type)).toEqual(["user-answer", "error"]);
  });
});

describe("turn outcomes", () => {
  /** Runs one answer to its ending and returns the stored history afterwards. */
  async function runAnswer(id: string, text = "hi") {
    const client = await connect();
    const endings = () =>
      client.messages.filter(
        (m) => m.type === "event" && (m.event.type === "turn-end" || m.event.type === "error"),
      ).length;
    const before = endings();
    client.send({ type: "answer", sessionId: id, text });
    // Ending events are broadcast once the turn has released its session.
    await waitUntil(() => endings() > before);
    client.ws.close();
    return { client, detail: await getSession(id) };
  }

  it("does not mark the CLI conversation started when the turn fails on a usage-limit result", async () => {
    await app.close();
    await start(["error-usage-limit", "answer-plain"]);
    const meta = await createSession();
    const { detail } = await runAnswer(meta.id);
    expect(detail.events.at(-1)).toEqual({
      type: "error",
      message: "You've hit your 5-hour limit · resets 12am (Europe/Belgrade)",
    });
    expect(detail.meta.cliStarted).toBeUndefined();

    await runAnswer(meta.id, "again");
    expect(harness.calls.map((c) => c.isFirst)).toEqual([true, true]);
    expect((await getSession(meta.id)).meta.cliStarted).toBe(true);
  });

  it("persists cliStarted once a turn completes, so a restarted server resumes", async () => {
    const meta = await createSession();
    await runAnswer(meta.id);
    expect((await store.getMeta(meta.id))?.cliStarted).toBe(true);

    // A new server (fresh TurnRunner) over the same data dir resumes the conversation.
    await app.close();
    harness = new FakeHarness([fixture("answer-plain")]);
    app = await buildApp({ store, harness, now: () => clock, logger: false });
    await app.ready();
    await runAnswer(meta.id, "next");
    expect(harness.calls[0]?.isFirst).toBe(false);
  });

  it("marks a turn cancelled after tutor output as started (the CLI conversation exists)", async () => {
    await app.close();
    await start(["diagnostic-first-turn", "answer-plain"], 5);
    const meta = await createSession();
    const client = await connect();
    client.send({ type: "answer", sessionId: meta.id, text: "first" });
    await client.waitFor(isEvent(meta.id, "tool-activity"));
    client.send({ type: "cancel", sessionId: meta.id });
    await client.waitFor(isEvent(meta.id, "error"));
    await waitUntil(() => harness.calls.length === 1);
    expect((await store.getMeta(meta.id))?.cliStarted).toBe(true);
  });

  it("reads legacy sessions without cliStarted from their history", async () => {
    await app.close();
    await start(["answer-plain"]);
    const poisoned = await createSession();
    for (const event of [
      { type: "user-answer", text: "Teach me", at: NOW.toISOString() },
      { type: "text", text: "You've hit your 5-hour limit" },
      { type: "error", message: "success", detail: "You've hit your 5-hour limit" },
    ] as const) {
      await store.appendEvent(poisoned.id, event);
    }
    const healthy = await createSession();
    for (const event of [
      { type: "user-answer", text: "Teach me", at: NOW.toISOString() },
      { type: "text", text: "Hello" },
      { type: "turn-end" },
    ] as const) {
      await store.appendEvent(healthy.id, event);
    }
    await runAnswer(poisoned.id);
    await runAnswer(healthy.id);
    expect(harness.calls.map((c) => [c.sessionId, c.isFirst])).toEqual([
      [poisoned.id, true],
      [healthy.id, false],
    ]);
  });

  it("ends a turn that produced neither text nor a question with a retryable error", async () => {
    await app.close();
    await start(["answer-tool-only"]);
    const meta = await createSession();
    const { client, detail } = await runAnswer(meta.id);
    expect(detail.events.map((e) => e.type)).toEqual([
      "user-answer",
      "tool-activity",
      "turn-end",
      "error",
    ]);
    expect(detail.events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringMatching(/without a reply.*try again/i),
    });
    expect(eventTypes(client.messages, meta.id).slice(-2)).toEqual(["turn-end", "error"]);
  });

  it("stores and broadcasts a question repeated with the same id only once", async () => {
    await app.close();
    await start(["answer-duplicate-question"]);
    const meta = await createSession();
    const { client, detail } = await runAnswer(meta.id);
    expect(detail.events.filter((e) => e.type === "question")).toHaveLength(1);
    expect(eventTypes(client.messages, meta.id).filter((t) => t === "question")).toHaveLength(1);
    expect(detail.nextSeq).toBe(detail.events.length);
  });
});

describe("course scheduling", () => {
  it("reschedules the skill just quizzed, not the overdue one the focus moves to", async () => {
    await app.close();
    const course = await store.createSession({ topic: "SQL", target: 4, kind: "course" });
    const yesterday = new Date(NOW.getTime() - 86_400_000).toISOString();
    const overdue = { level: 3, lastTestedAt: yesterday, dueAt: yesterday } as const;
    await store.updateReview(() => ({ [course.id]: { a: overdue, b: overdue } }));
    const skills = (focus: string): Skill[] => [
      { id: "a", name: "A", level: 3, focus: focus === "a" },
      { id: "b", name: "B", level: 3, focus: focus === "b" },
      { id: "z", name: "Z", level: 0 },
    ];
    const courseTurns: HarnessAdapter = {
      async *runTurn({ isFirst }) {
        // Turn 1 is about to quiz A; after the answer, turn 2 holds A and moves on to B.
        yield {
          type: "skill-map",
          map: { topic: "SQL", target: 4, skills: skills(isFirst ? "a" : "b") },
        };
        yield { type: "text", text: "next" };
        yield { type: "turn-end" };
      },
      health: async () => ({ ok: true }),
    };
    app = await buildApp({ store, harness: courseTurns, now: () => clock, logger: false });
    await app.ready();
    const client = await connect();

    client.send({ type: "answer", sessionId: course.id, text: "start" });
    await client.waitFor(isEvent(course.id, "turn-end"));
    // Focused, not quizzed yet: untouched.
    expect((await store.readReview())[course.id]).toEqual({ a: overdue, b: overdue });

    client.send({ type: "answer", sessionId: course.id, text: "my answer" });
    await waitUntil(() => eventTypes(client.messages, course.id).filter(isTurnEnd).length === 2);
    expect((await store.readReview())[course.id]).toEqual({
      a: {
        level: 3,
        lastTestedAt: NOW.toISOString(),
        dueAt: new Date(NOW.getTime() + 4 * 86_400_000).toISOString(),
      },
      b: overdue,
    });
  });
});

describe("POST /api/reviews", () => {
  /** A course placed on a map, with `review.json` entries due at `dueAt`. */
  async function seedCourse(topic: string, dueAt: string) {
    const meta = await store.createSession({ topic, target: 4, kind: "course" });
    await store.writeMap(meta.id, {
      topic,
      target: 4,
      skills: [
        { id: "basics", name: `${topic} basics`, level: 2 },
        { id: "unseen", name: `${topic} later`, level: 0 },
      ],
    });
    await store.updateReview((state) => ({
      ...state,
      [meta.id]: {
        basics: { level: 2, lastTestedAt: NOW.toISOString(), dueAt },
        unseen: { level: 0, lastTestedAt: NOW.toISOString(), dueAt },
      },
    }));
    return meta;
  }

  it("creates a review session and starts its drill over the due skills", async () => {
    const sql = await seedCourse("SQL", "2026-12-09T00:00:00.000Z");
    const tcp = await seedCourse("TCP", "2026-12-10T06:00:00.000Z");
    const later = await seedCourse("Rust", "2026-12-30T00:00:00.000Z");
    const client = await connect();

    const res = await app.inject({ method: "POST", url: "/api/reviews" });
    expect(res.statusCode).toBe(201);
    const meta = res.json<SessionMeta>();
    expect(meta).toMatchObject({ kind: "review", topic: "Mixed review", status: "active" });

    await client.waitFor(isEvent(meta.id, "turn-end"));
    expect(harness.calls).toHaveLength(1);
    const call = harness.calls[0]!;
    expect(call).toMatchObject({ sessionId: meta.id, cwd: store.workDir(meta.id), isFirst: true });
    expect(call.input).toMatch(/^Review drill/);
    // Due skills, namespaced by course and soonest first; level 0 and not-yet-due left out.
    expect(call.input.indexOf(`"${sql.id}:basics"`)).toBeGreaterThan(0);
    expect(call.input.indexOf(`"${tcp.id}:basics"`)).toBeGreaterThan(
      call.input.indexOf(`"${sql.id}:basics"`),
    );
    expect(call.input).not.toContain(":unseen");
    expect(call.input).not.toContain(later.id);

    const detail = await getSession(meta.id);
    expect(detail.events[0]).toMatchObject({
      type: "user-answer",
      text: call.input,
      synthetic: true,
    });
    // The review session is not a course: it neither joins the queue nor gets entries.
    const due = (await app.inject("/api/review/due")).json<DueItem[]>();
    expect(due.every((d) => d.sessionId !== meta.id)).toBe(true);
    expect((await store.readReview())[meta.id]).toBeUndefined();
  });

  it("writes back to the source course once the focused skill has been quizzed", async () => {
    const sql = await seedCourse("SQL", "2026-12-09T00:00:00.000Z");
    await app.close();
    const reviewTurn: HarnessAdapter = {
      async *runTurn({ isFirst }) {
        // Turn 1 focuses basics before quizzing it; turn 2 reports it held after the answer.
        yield {
          type: "skill-map",
          map: {
            topic: "Mixed review",
            target: 5,
            skills: [{ id: `${sql.id}:basics`, name: "SQL basics", level: 2, focus: isFirst }],
          },
        };
        yield { type: "turn-end" };
      },
      health: async () => ({ ok: true }),
    };
    app = await buildApp({ store, harness: reviewTurn, now: () => clock, logger: false });
    await app.ready();
    const client = await connect();

    const meta = (await app.inject({ method: "POST", url: "/api/reviews" })).json<SessionMeta>();
    await client.waitFor(isEvent(meta.id, "turn-end"));
    // Focused but not yet quizzed: the course's schedule is untouched.
    expect((await store.readReview())[sql.id]?.basics?.dueAt).toBe("2026-12-09T00:00:00.000Z");

    client.send({ type: "answer", sessionId: meta.id, text: "my answer" });
    await waitUntil(() => eventTypes(client.messages, meta.id).filter(isTurnEnd).length === 2);
    expect((await getSession(meta.id)).map?.skills[0]?.id).toBe(`${sql.id}:basics`);
    expect((await store.readMap(sql.id))?.skills[0]).toMatchObject({ id: "basics", level: 2 });
    expect((await store.readReview())[sql.id]?.basics).toEqual({
      level: 2,
      lastTestedAt: NOW.toISOString(),
      dueAt: new Date(NOW.getTime() + 2 * 86_400_000).toISOString(),
    });
  });

  it("starts one review when asked twice at once, and lists it", async () => {
    await app.close();
    await start(["diagnostic-first-turn"], 5);
    await seedCourse("SQL", "2026-12-09T00:00:00.000Z");
    const [a, b] = await Promise.all([
      app.inject({ method: "POST", url: "/api/reviews" }),
      app.inject({ method: "POST", url: "/api/reviews" }),
    ]);
    expect(a.json<SessionMeta>().id).toBe(b.json<SessionMeta>().id);
    const reviews = (await app.inject("/api/sessions"))
      .json<SessionSummary[]>()
      .filter((s) => s.meta.kind === "review");
    expect(reviews.map((s) => s.meta.id)).toEqual([a.json<SessionMeta>().id]);
    await waitUntil(() => harness.calls.length > 0);
    expect(harness.calls).toHaveLength(1);
  });

  it("refuses with 409 when nothing is due", async () => {
    await seedCourse("Rust", "2026-12-30T00:00:00.000Z");
    const res = await app.inject({ method: "POST", url: "/api/reviews" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "nothing is due for review" });
    expect((await store.listSessions()).filter((s) => s.meta.kind === "review")).toEqual([]);
    expect(harness.calls).toHaveLength(0);
  });
});

describe("DELETE /api/sessions/:id", () => {
  const del = (id: string, headers: Record<string, string> = {}) =>
    app.inject({ method: "DELETE", url: `/api/sessions/${id}`, headers });

  it("removes the session, its work dir and its review entries", async () => {
    const meta = await createSession();
    const other = await createSession();
    const entry = { level: 2, lastTestedAt: NOW.toISOString(), dueAt: NOW.toISOString() } as const;
    await store.updateReview(() => ({ [meta.id]: { a: entry }, [other.id]: { a: entry } }));

    const res = await del(meta.id);
    expect(res.statusCode).toBe(204);
    expect(existsSync(join(store.dataDir, "sessions", meta.id))).toBe(false);
    expect(existsSync(store.workDir(meta.id))).toBe(false);
    expect(Object.keys(await store.readReview())).toEqual([other.id]);
    expect((await app.inject(`/api/sessions/${meta.id}`)).statusCode).toBe(404);
    expect((await store.listSessions()).map((s) => s.meta.id)).toEqual([other.id]);
  });

  it("returns 404 for unknown or malformed ids", async () => {
    expect((await del("00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
    expect((await del("..%2F..%2Fetc")).statusCode).toBe(404);
  });

  it("aborts a running turn first and leaves nothing behind", async () => {
    await app.close();
    await start(["diagnostic-first-turn"], 20);
    const meta = await createSession();
    const client = await connect();
    client.send({ type: "answer", sessionId: meta.id, text: "first" });
    await client.waitFor(isEvent(meta.id, "tool-activity"));

    expect((await del(meta.id)).statusCode).toBe(204);
    expect(existsSync(join(store.dataDir, "sessions", meta.id))).toBe(false);
    expect(existsSync(store.workDir(meta.id))).toBe(false);
    // An answer to the deleted session is refused instead of re-creating it.
    client.send({ type: "answer", sessionId: meta.id, text: "again" });
    const rejected = await client.waitFor((m) => m.type === "rejected");
    expect(rejected).toMatchObject({ sessionId: meta.id, reason: "unknown session" });
    expect(harness.calls).toHaveLength(1);
  });

  it("is refused from a foreign Origin", async () => {
    const meta = await createSession();
    expect((await del(meta.id, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect(await store.getMeta(meta.id)).not.toBeNull();
  });

  it("calls harness.closeSession(id) before removing the session directory", async () => {
    const meta = await createSession();
    let dirExistedDuringClose: boolean | undefined;
    let closedId: string | undefined;
    (harness as HarnessAdapter).closeSession = async (id: string) => {
      closedId = id;
      dirExistedDuringClose = existsSync(store.workDir(id));
    };

    expect((await del(meta.id)).statusCode).toBe(204);
    expect(closedId).toBe(meta.id);
    expect(dirExistedDuringClose).toBe(true);
    expect(existsSync(store.workDir(meta.id))).toBe(false);
  });
});

describe("course bootstrap", () => {
  it("stores the topic without natural-language scaffolding", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { topic: "I want to master Rust ownership", target: 4 },
    });
    expect(res.json<SessionMeta>().topic).toBe("Rust ownership");
  });

  it("starts the opening turn on request with a synthetic prompt", async () => {
    const meta = await createSession();
    const client = await connect();
    client.send({ type: "start", sessionId: meta.id });
    await client.waitFor(isEvent(meta.id, "turn-end"));
    const opening = "Teach me SQL. Target level 4/5.";
    expect(harness.calls[0]).toMatchObject({ input: opening, isFirst: true });
    expect((await getSession(meta.id)).events[0]).toEqual({
      type: "user-answer",
      text: opening,
      at: NOW.toISOString(),
      synthetic: true,
    });

    // Once the learner has answered, the session is past its bootstrap.
    client.send({ type: "answer", sessionId: meta.id, text: "SELECT 1" });
    await waitUntil(() => eventTypes(client.messages, meta.id).filter(isTurnEnd).length === 2);
    client.send({ type: "start", sessionId: meta.id });
    expect(await client.waitFor((m) => m.type === "rejected")).toMatchObject({
      sessionId: meta.id,
      reason: "the session has already started",
    });
    expect(harness.calls).toHaveLength(2);
  });

  it("re-runs the bootstrap when a failed opening turn is started again", async () => {
    await app.close();
    await start(["error-usage-limit", "answer-plain"]);
    const meta = await createSession();
    const client = await connect();
    client.send({ type: "start", sessionId: meta.id });
    await client.waitFor(isEvent(meta.id, "error"));
    client.send({ type: "start", sessionId: meta.id });
    await client.waitFor(isEvent(meta.id, "turn-end"));
    expect(harness.calls.map((c) => [c.input, c.isFirst])).toEqual([
      ["Teach me SQL. Target level 4/5.", true],
      ["Teach me SQL. Target level 4/5.", true],
    ]);
    const answers = (await getSession(meta.id)).events.filter((e) => e.type === "user-answer");
    expect(answers.every((e) => e.synthetic)).toBe(true);
  });
});

describe("course status", () => {
  it("persists status mastered once the course map reaches the target", async () => {
    await app.close();
    const mastered: HarnessAdapter = {
      async *runTurn() {
        yield {
          type: "skill-map",
          map: { topic: "SQL", target: 4, skills: [{ id: "a", name: "A", level: 4 }] },
        };
        yield { type: "text", text: "Done!" };
        yield { type: "turn-end" };
      },
      health: async () => ({ ok: true }),
    };
    app = await buildApp({ store, harness: mastered, now: () => clock, logger: false });
    await app.ready();
    const meta = await createSession();
    const client = await connect();
    client.send({ type: "answer", sessionId: meta.id, text: "go" });
    await client.waitFor(isEvent(meta.id, "turn-end"));
    expect((await store.getMeta(meta.id))?.status).toBe("mastered");
  });
});

describe("loopback Host and Origin guards", () => {
  const post = (headers: Record<string, string>, url = "/api/sessions") =>
    app.inject({ method: "POST", url, headers, payload: { topic: "SQL", target: 4 } });

  const hostile: Array<[string, Record<string, string>]> = [
    ["a foreign Origin", { origin: "https://evil.example" }],
    ["Origin: null", { origin: "null" }],
    ["a rebound Host", { host: "evil.rebind.tld:4747" }],
    ["a loopback-looking foreign Origin", { origin: "http://127.0.0.1.evil.example" }],
    ["an unparsable Origin", { origin: "not a url" }],
    ["a browser request without Origin", { "sec-fetch-site": "cross-site" }],
  ];

  it.each(hostile)("rejects POST /api/sessions with %s and creates nothing", async (_, headers) => {
    const res = await post(headers);
    expect(res.statusCode).toBe(403);
    expect(await store.listSessions()).toEqual([]);
  });

  it.each(hostile)("rejects a ws upgrade with %s and starts no turn", async (_, headers) => {
    await expect(app.injectWS("/api/ws", { headers })).rejects.toThrow(/403/);
    expect(harness.calls).toHaveLength(0);
  });

  it("rejects POST /api/reviews from a foreign Origin", async () => {
    const res = await post({ origin: "https://evil.example" }, "/api/reviews");
    expect(res.statusCode).toBe(403);
    expect(await store.listSessions()).toEqual([]);
  });

  it("rejects every request, reads included, for a rebound Host", async () => {
    for (const url of ["/api/sessions", "/api/health", "/"]) {
      const res = await app.inject({ url, headers: { host: "evil.rebind.tld:4747" } });
      expect(res.statusCode).toBe(403);
    }
  });

  it.each([
    ["the Vite dev proxy", { host: "127.0.0.1:5173", origin: "http://127.0.0.1:5173" }],
    ["same-origin 127.0.0.1", { host: "127.0.0.1:4747", origin: "http://127.0.0.1:4747" }],
    ["same-origin localhost", { host: "localhost:4747", origin: "http://localhost:4747" }],
    ["same-origin [::1]", { host: "[::1]:4747", origin: "http://[::1]:4747" }],
    ["a non-browser client", { host: "127.0.0.1:4747" }],
  ])("accepts %s", async (_, headers) => {
    expect((await post(headers)).statusCode).toBe(201);
    const ws = await app.injectWS("/api/ws", { headers });
    ws.terminate();
  });

  it("accepts an explicitly configured HOST but never a wildcard bind address", async () => {
    const lan = await buildApp({
      store,
      harness,
      allowedHosts: ["socrates.lan", "0.0.0.0", "::"],
      logger: false,
    });
    try {
      const res = await lan.inject({
        method: "POST",
        url: "/api/sessions",
        headers: { host: "socrates.lan:4747", origin: "http://socrates.lan:4747" },
        payload: { topic: "SQL", target: 4 },
      });
      expect(res.statusCode).toBe(201);
      for (const host of ["0.0.0.0:4747", "[::]:4747"]) {
        expect((await lan.inject({ url: "/api/sessions", headers: { host } })).statusCode).toBe(
          403,
        );
      }
    } finally {
      await lan.close();
    }
  });
});

const isTurnEnd = (type: string) => type === "turn-end";

async function waitUntil(cond: () => boolean, timeoutMs = 5_000) {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("ws connection hygiene", () => {
  /** A real listening server and ws client, so shutdown waits on actual sockets. */
  async function listen(heartbeatMs?: number) {
    await app.close();
    store = new Store(mkdtempSync(join(tmpdir(), "socrates-http-")), () => {});
    app = await buildApp({ store, harness, logger: false, heartbeatMs });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`);
    await new Promise((resolve) => ws.once("open", resolve));
    return ws;
  }
  /** Stops reading the client's socket: it answers neither pings nor the close handshake. */
  const freeze = (ws: WebSocket) =>
    (ws as unknown as { _socket: { pause(): void } })._socket.pause();

  it("closes clients that never finish the close handshake without hanging shutdown", async () => {
    const ws = await listen();
    freeze(ws);
    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(3_000);
    ws.terminate();
  });

  it("pings clients and drops the ones that stop answering", async () => {
    const ws = await listen(20);
    await new Promise((resolve) => ws.once("ping", resolve)); // the client pongs back
    expect(app.websocketServer.clients.size).toBe(1);
    freeze(ws);
    await waitUntil(() => app.websocketServer.clients.size === 0);
    ws.terminate();
  });
});

describe("static hosting", () => {
  it("serves the web build with index.html as the client-route fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "socrates-web-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Socrates</title>");
    const web = await buildApp({ store, harness, staticDir: dir, logger: false });
    try {
      for (const url of ["/", "/s/abc?view=chat"]) {
        const res = await web.inject(url);
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain("<title>Socrates</title>");
      }
      expect((await web.inject("/api/nope")).statusCode).toBe(404);
    } finally {
      await web.close();
    }
  });
});
