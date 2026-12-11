import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta, Skill, SkillMap } from "@socrates/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "../store/store.js";
import { reviewSkillId } from "./mixed.js";
import { INTERVAL_DAYS } from "./schedule.js";
import { applyCourseMap, deleteSession, writeBackReviewMap } from "./writeback.js";

const DAY = 86_400_000;
const T0 = new Date("2026-12-01T12:00:00.000Z");
const NOW = new Date(T0.getTime() + 10 * DAY);
const at = (date: Date, days = 0) => new Date(date.getTime() + days * DAY).toISOString();
const old = { lastTestedAt: at(T0), dueAt: at(T0, 2) };

let store: Store;
let logs: string[];
let sql: SessionMeta;
let tcp: SessionMeta;

const skills = (...list: Skill[]) => list;

async function course(topic: string, list: Skill[]) {
  const meta = await store.createSession({ topic, target: 4, kind: "course" });
  await store.writeMap(meta.id, { topic, target: 4, skills: list });
  await store.updateReview((state) => ({
    ...state,
    [meta.id]: Object.fromEntries(list.map((s) => [s.id, { level: s.level, ...old }])),
  }));
  return meta;
}

const reviewMap = (...list: Skill[]): SkillMap => ({
  topic: "Mixed review",
  target: 5,
  skills: list,
});

beforeEach(async () => {
  logs = [];
  store = new Store(mkdtempSync(join(tmpdir(), "socrates-writeback-")), () => {});
  // Both courses have a skill called "basics": only the namespace tells them apart.
  sql = await course(
    "SQL",
    skills(
      { id: "basics", name: "SELECT basics", level: 2, focus: true },
      { id: "joins", name: "Joins", level: 3 },
    ),
  );
  tcp = await course("TCP", skills({ id: "basics", name: "Handshake", level: 2 }));
});

const write = (map: SkillMap, drilled: string[] = []) =>
  writeBackReviewMap(store, map, new Set(drilled), NOW, (m) => logs.push(m));

describe("writeBackReviewMap", () => {
  it("writes a level change to the right course and skill, map and review schedule", async () => {
    await write(
      reviewMap(
        { id: reviewSkillId(sql.id, "basics"), name: "SELECT basics", level: 3, focus: true },
        { id: reviewSkillId(tcp.id, "basics"), name: "Handshake", level: 2 },
      ),
    );

    const sqlMap = await store.readMap(sql.id);
    expect(sqlMap?.skills).toEqual([
      { id: "basics", name: "SELECT basics", level: 3, focus: true },
      { id: "joins", name: "Joins", level: 3 },
    ]);
    expect((await store.readMap(tcp.id))?.skills[0]?.level).toBe(2);

    const review = await store.readReview();
    expect(review[sql.id]?.basics).toEqual({
      level: 3,
      lastTestedAt: at(NOW),
      dueAt: at(NOW, INTERVAL_DAYS[3]),
    });
    // Untouched skills keep their entries, also the course's own focus skill elsewhere.
    expect(review[sql.id]?.joins).toEqual({ level: 3, ...old });
    expect(review[tcp.id]?.basics).toEqual({ level: 2, ...old });
  });

  it("counts a held level as tested only when the review drilled it", async () => {
    const tcpBasics = reviewSkillId(tcp.id, "basics");
    await write(
      reviewMap(
        { id: tcpBasics, name: "Handshake", level: 2 },
        // Focus marks what the review quizzes next: not tested yet, nor is the course's focus.
        { id: reviewSkillId(sql.id, "basics"), name: "SELECT basics", level: 2, focus: true },
      ),
      [tcpBasics],
    );
    const review = await store.readReview();
    expect(review[tcp.id]?.basics).toEqual({
      level: 2,
      lastTestedAt: at(NOW),
      dueAt: at(NOW, INTERVAL_DAYS[2]),
    });
    expect(review[sql.id]?.basics).toEqual({ level: 2, ...old });
  });

  it("resets a dropped level to due tomorrow", async () => {
    await write(reviewMap({ id: reviewSkillId(sql.id, "joins"), name: "Joins", level: 1 }));
    expect((await store.readReview())[sql.id]?.joins).toEqual({
      level: 1,
      lastTestedAt: at(NOW),
      dueAt: at(NOW, 1),
    });
  });

  it("ignores and logs ids that name no course skill", async () => {
    const review = await store.createSession({ topic: "Mixed review", target: 5, kind: "review" });
    const before = await store.readReview();
    await write(
      reviewMap(
        { id: "basics", name: "not namespaced", level: 5 },
        { id: reviewSkillId("00000000-0000-4000-8000-000000000000", "x"), name: "gone", level: 5 },
        { id: reviewSkillId(review.id, "x"), name: "a review session", level: 5 },
        { id: reviewSkillId(sql.id, "nope"), name: "unknown skill", level: 5 },
      ),
    );
    expect(await store.readReview()).toEqual(before);
    expect((await store.readMap(sql.id))?.skills.map((s) => s.level)).toEqual([2, 3]);
    expect(logs).toHaveLength(4);
  });
});

describe("course schedule lock", () => {
  it("never lets a review write-back interleave with a course turn on the same course", async () => {
    // The write-back runs while the course turn is between its map.json and review.json.
    const basics = reviewSkillId(sql.id, "basics");
    const writeMap = store.writeMap.bind(store);
    let writeBack: Promise<void> | undefined;
    vi.spyOn(store, "writeMap").mockImplementation(async (id, map) => {
      await writeMap(id, map);
      writeBack ??= write(reviewMap({ id: basics, name: "SELECT basics", level: 5 }), [basics]);
      await new Promise((r) => setTimeout(r, 30)); // time for an unlocked write-back to finish
    });
    await applyCourseMap(
      store,
      sql.id,
      { topic: "SQL", target: 4, skills: [{ id: "basics", name: "SELECT basics", level: 1 }] },
      NOW,
    );
    await writeBack;

    // Whichever ran last, map.json and review.json agree on it.
    const level = (await store.readMap(sql.id))?.skills.find((s) => s.id === "basics")?.level;
    expect((await store.readReview())[sql.id]?.basics?.level).toBe(level);
  });
});

describe("course mastery status", () => {
  const map = (...levels: Skill["level"][]): SkillMap => ({
    topic: "SQL",
    target: 4,
    skills: levels.map((level, i) => ({ id: `s${i}`, name: `S${i}`, level })),
  });

  it("marks a course mastered once every skill reaches the target, and active again below it", async () => {
    await applyCourseMap(store, sql.id, map(4, 3), NOW);
    expect((await store.getMeta(sql.id))?.status).toBe("active");
    await applyCourseMap(store, sql.id, map(4, 5), NOW);
    expect((await store.getMeta(sql.id))?.status).toBe("mastered");
    await applyCourseMap(store, sql.id, map(4, 2), NOW);
    expect((await store.getMeta(sql.id))?.status).toBe("active");
  });

  it("updates the status when a mixed review writes levels back", async () => {
    await write(
      reviewMap(
        { id: reviewSkillId(sql.id, "basics"), name: "SELECT basics", level: 4 },
        { id: reviewSkillId(sql.id, "joins"), name: "Joins", level: 4 },
      ),
    );
    expect((await store.getMeta(sql.id))?.status).toBe("mastered");
    expect((await store.getMeta(tcp.id))?.status).toBe("active");
  });
});

describe("deleteSession", () => {
  it("removes the session's files, work dir and review entries only", async () => {
    await deleteSession(store, sql.id);
    expect(await store.getMeta(sql.id)).toBeNull();
    expect(await store.readReview()).toEqual({ [tcp.id]: expect.any(Object) });
    expect((await store.listSessions()).map((s) => s.meta.id)).toEqual([tcp.id]);
  });
});
