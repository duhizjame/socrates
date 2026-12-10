import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta, Skill, SkillMap } from "@socrates/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../store/store.js";
import { reviewSkillId } from "./mixed.js";
import { INTERVAL_DAYS } from "./schedule.js";
import { writeBackReviewMap } from "./writeback.js";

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
