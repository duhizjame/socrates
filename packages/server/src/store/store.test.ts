import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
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

  it("lists only sessions of a kind, without reading the maps of the others", async () => {
    const course = await store.createSession({ topic: "A", target: 4, kind: "course" });
    const review = await store.createSession({ topic: "R", target: 5, kind: "review" });
    writeFileSync(join(dataDir, "sessions", review.id, "map.json"), "{");
    expect((await store.listSessions("course")).map((s) => s.meta.id)).toEqual([course.id]);
    expect(log).not.toHaveBeenCalled();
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

describe("Store corrupt JSON", () => {
  const corruptions = [
    ["0-byte", ""],
    ["truncated", '{"id": "x", "top'],
  ] as const;

  it.each(corruptions)("skips a session with a %s meta.json when listing", async (_, text) => {
    const good = await store.createSession({ topic: "A", target: 4, kind: "course" });
    const bad = await store.createSession({ topic: "B", target: 4, kind: "course" });
    writeFileSync(join(dataDir, "sessions", bad.id, "meta.json"), text);
    expect((await store.listSessions()).map((s) => s.meta.id)).toEqual([good.id]);
    expect(await store.getMeta(bad.id)).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("meta.json"));
  });

  it.each(corruptions)("lists a session with a %s map.json without its map", async (_, text) => {
    const meta = await store.createSession({ topic: "A", target: 4, kind: "course" });
    writeFileSync(join(dataDir, "sessions", meta.id, "map.json"), text);
    expect(await store.listSessions()).toEqual([{ meta, map: null }]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("map.json"));
  });

  it.each(corruptions)("defaults a %s review.json to an empty state", async (_, text) => {
    writeFileSync(join(dataDir, "review.json"), text);
    expect(await store.readReview()).toEqual({});
    expect(log).toHaveBeenCalledWith(expect.stringContaining("review.json"));
  });

  it("loads JSON written by earlier versions unchanged", async () => {
    const meta = await store.createSession({ topic: "A", target: 4, kind: "course" });
    const dir = join(dataDir, "sessions", meta.id);
    writeFileSync(join(dir, "map.json"), JSON.stringify(map)); // compact, no trailing newline
    expect(await store.readMap(meta.id)).toEqual(map);
  });
});

describe("Store.exclusive", () => {
  it("runs tasks under one key one at a time, in call order, and other keys freely", async () => {
    const log: string[] = [];
    const task = (name: string, ms: number) => async () => {
      log.push(`${name} start`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`${name} end`);
      return name;
    };
    const results = await Promise.all([
      store.exclusive("k", task("a", 20)),
      store.exclusive("k", task("b", 1)),
      store.exclusive("other", task("c", 1)),
    ]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(log).toEqual(["a start", "c start", "c end", "a end", "b start", "b end"]);
  });

  it("releases the key when a task fails", async () => {
    await expect(store.exclusive("k", () => Promise.reject(new Error("boom")))).rejects.toThrow(
      "boom",
    );
    expect(await store.exclusive("k", async () => "next")).toBe("next");
  });

  it("does not share a queue with file writes of the same name", async () => {
    // A lock key that happens to equal a file path must not deadlock a write inside it.
    const { id } = await store.createSession({ topic: "SQL", target: 4, kind: "course" });
    const path = join(dataDir, "sessions", id, "map.json");
    await store.exclusive(path, () => store.writeMap(id, map));
    expect(await store.readMap(id)).toEqual(map);
  });
});
