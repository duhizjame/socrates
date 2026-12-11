import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SkillMap, StoredEvent } from "@socrates/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "./store.js";

let dataDir: string;
let store: Store;
let log: ReturnType<typeof vi.fn<(message: string) => void>>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "socrates-store-"));
  log = vi.fn();
  store = new Store(dataDir, log);
});

const map: SkillMap = {
  topic: "SQL",
  target: 4,
  skills: [{ id: "a", name: "A", level: 2 }],
};

describe("Store sessions", () => {
  it("creates a session with meta, empty events and a work dir", async () => {
    const meta = await store.createSession({ topic: "SQL", target: 4, kind: "course" });
    expect(meta).toMatchObject({ topic: "SQL", target: 4, kind: "course", status: "active" });
    expect(meta.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(existsSync(store.workDir(meta.id))).toBe(true);
    expect(await store.getMeta(meta.id)).toEqual(meta);
    expect(await store.readEvents(meta.id)).toEqual([]);
    expect(await store.readMap(meta.id)).toBeNull();
  });

  it("returns null for unknown sessions and rejects ids that are not uuids", async () => {
    expect(await store.getMeta("00000000-0000-4000-8000-000000000000")).toBeNull();
    await expect(store.getMeta("../etc")).rejects.toThrow(/invalid session id/);
    expect(() => store.workDir("../../x")).toThrow(/invalid session id/);
    expect(await store.findMeta("../etc")).toBeNull();
  });

  it("lists sessions with their maps, most recently active first", async () => {
    const a = await store.createSession({ topic: "A", target: 4, kind: "course" });
    const b = await store.createSession({ topic: "B", target: 5, kind: "course" });
    await store.writeMap(a.id, map);
    await store.updateMeta(a.id, { lastActiveAt: new Date(Date.now() + 1000).toISOString() });
    const list = await store.listSessions();
    expect(list.map((s) => s.meta.id)).toEqual([a.id, b.id]);
    expect(list[0]?.map).toEqual(map);
    expect(list[1]?.map).toBeNull();
  });
});

describe("Store events", () => {
  it("appends and reads events in order", async () => {
    const { id } = await store.createSession({ topic: "SQL", target: 4, kind: "course" });
    const events: StoredEvent[] = [
      { type: "user-answer", text: "hi", at: new Date().toISOString() },
      { type: "text", text: "hello" },
      { type: "turn-end", costUsd: 0.1 },
    ];
    for (const e of events) await store.appendEvent(id, e);
    expect(await store.readEvents(id)).toEqual(events);
  });

  it("keeps order for concurrent appends", async () => {
    const { id } = await store.createSession({ topic: "SQL", target: 4, kind: "course" });
    const events: StoredEvent[] = Array.from({ length: 200 }, (_, i) => ({
      type: "text",
      text: `${i} ${"x".repeat(i * 50)}`,
    }));
    await Promise.all(events.map((e) => store.appendEvent(id, e)));
    expect(await store.readEvents(id)).toEqual(events);
  });

  it("returns each appended event's seq, its index among the stored events", async () => {
    const { id } = await store.createSession({ topic: "SQL", target: 4, kind: "course" });
    const seqs = await Promise.all(
      ["a", "b", "c"].map((text) => store.appendEvent(id, { type: "text", text })),
    );
    expect(seqs).toEqual([0, 1, 2]);
    expect(await store.readEventSnapshot(id)).toMatchObject({ nextSeq: 3 });

    // A fresh store (e.g. after a restart) continues the numbering, skipping corrupt lines.
    appendFileSync(join(dataDir, "sessions", id, "events.jsonl"), "garbage\n");
    const reopened = new Store(dataDir, log);
    expect(await reopened.appendEvent(id, { type: "text", text: "d" })).toBe(3);
    const { events, nextSeq } = await reopened.readEventSnapshot(id);
    expect(nextSeq).toBe(4);
    expect(events.map((e) => (e.type === "text" ? e.text : e.type))).toEqual(["a", "b", "c", "d"]);
  });

  it("does not glue a new event onto a torn last line", async () => {
    const { id } = await store.createSession({ topic: "SQL", target: 4, kind: "course" });
    await store.appendEvent(id, { type: "text", text: "one" });
    appendFileSync(join(dataDir, "sessions", id, "events.jsonl"), '{"type":"te');
    const reopened = new Store(dataDir, log);
    expect(await reopened.appendEvent(id, { type: "text", text: "two" })).toBe(1);
    expect(await reopened.readEvents(id)).toEqual([
      { type: "text", text: "one" },
      { type: "text", text: "two" },
    ]);
  });

  it("runs the snapshot capture with no append in between", async () => {
    const { id } = await store.createSession({ topic: "SQL", target: 4, kind: "course" });
    const appending = store.appendEvent(id, { type: "text", text: "a" });
    const snap = store.readEventSnapshot(id, () => "captured");
    const later = store.appendEvent(id, { type: "text", text: "b" });
    expect(await snap).toEqual({
      events: [{ type: "text", text: "a" }],
      nextSeq: 1,
      captured: "captured",
    });
    await Promise.all([appending, later]);
  });

  it("skips corrupt and invalid lines and logs them", async () => {
    const { id } = await store.createSession({ topic: "SQL", target: 4, kind: "course" });
    await store.appendEvent(id, { type: "text", text: "one" });
    appendFileSync(join(dataDir, "sessions", id, "events.jsonl"), '{"type":"te\n{"type":"nope"}\n');
    await store.appendEvent(id, { type: "text", text: "two" });
    expect(await store.readEvents(id)).toEqual([
      { type: "text", text: "one" },
      { type: "text", text: "two" },
    ]);
    expect(log).toHaveBeenCalledTimes(2);
  });
});

describe("Store files", () => {
  it("writes map.json atomically, leaving no temp files", async () => {
    const { id } = await store.createSession({ topic: "SQL", target: 4, kind: "course" });
    await Promise.all([store.writeMap(id, map), store.writeMap(id, { ...map, target: 5 })]);
    const dir = join(dataDir, "sessions", id);
    expect(readdirSync(dir).sort()).toEqual(["events.jsonl", "map.json", "meta.json"]);
    expect(JSON.parse(readFileSync(join(dir, "map.json"), "utf8")).skills).toEqual(map.skills);
  });

  it("serialises review updates and starts from an empty state", async () => {
    expect(await store.readReview()).toEqual({});
    const at = new Date().toISOString();
    await Promise.all(
      ["a", "b", "c"].map((skill) =>
        store.updateReview((state) => ({
          ...state,
          s: { ...state.s, [skill]: { level: 1, lastTestedAt: at, dueAt: at } },
        })),
      ),
    );
    expect(Object.keys((await store.readReview()).s ?? {}).sort()).toEqual(["a", "b", "c"]);
  });
});
