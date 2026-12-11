import type { ReviewEntry, SessionSummary, Skill, SkillMap, StoredEvent } from "@socrates/protocol";
import { describe, expect, it } from "vitest";
import { dueQueue, INTERVAL_DAYS, quizzedSkills, scheduleSkills } from "./schedule.js";

const DAY = 86_400_000;
const T0 = new Date("2026-12-01T12:00:00.000Z");
const at = (days: number) => new Date(T0.getTime() + days * DAY).toISOString();

const mapOf = (...skills: Skill[]): SkillMap => ({ topic: "SQL", target: 4, skills });
const entry = (level: ReviewEntry["level"], testedDay: number, dueDay: number): ReviewEntry => ({
  level,
  lastTestedAt: at(testedDay),
  dueAt: at(dueDay),
});

describe("scheduleSkills", () => {
  it("uses the spec intervals", () => {
    expect(INTERVAL_DAYS).toEqual([1, 1, 2, 4, 8, 16]);
  });

  const now = new Date(at(10));
  it.each([
    {
      case: "new skill is scheduled from its placed level",
      prev: undefined,
      skill: { id: "a", name: "A", level: 2 } as Skill,
      want: entry(2, 10, 12),
    },
    {
      case: "level rose → tested now, interval of the new level",
      prev: entry(2, 0, 2),
      skill: { id: "a", name: "A", level: 3 } as Skill,
      want: entry(3, 10, 14),
    },
    {
      case: "held while focus (about to be taught), not drilled → unchanged",
      prev: entry(3, 0, 4),
      skill: { id: "a", name: "A", level: 3, focus: true } as Skill,
      want: entry(3, 0, 4),
    },
    {
      case: "held, not focus → unchanged",
      prev: entry(3, 0, 4),
      skill: { id: "a", name: "A", level: 3 } as Skill,
      want: entry(3, 0, 4),
    },
    {
      case: "dropped → due in one day",
      prev: entry(4, 0, 8),
      skill: { id: "a", name: "A", level: 2 } as Skill,
      want: entry(2, 10, 11),
    },
    {
      case: "level 5 → 16 days",
      prev: entry(4, 0, 8),
      skill: { id: "a", name: "A", level: 5 } as Skill,
      want: entry(5, 10, 26),
    },
  ])("$case", ({ prev, skill, want }) => {
    const next = scheduleSkills(prev ? { a: prev } : undefined, mapOf(skill), now);
    expect(next.a).toEqual(want);
  });

  it("treats held skills drilled in a mixed review as tested, and only those", () => {
    const next = scheduleSkills(
      { a: entry(3, 0, 4), b: entry(2, 0, 2) },
      mapOf({ id: "a", name: "A", level: 3 }, { id: "b", name: "B", level: 2 }),
      now,
      new Set(["a"]),
    );
    expect(next).toEqual({ a: entry(3, 10, 14), b: entry(2, 0, 2) });
  });

  it("reschedules the drilled skill, not the overdue one the focus just moved to", () => {
    const next = scheduleSkills(
      { a: entry(3, 0, 4), b: entry(3, 0, 9) },
      mapOf(
        { id: "a", name: "A", level: 3 },
        { id: "b", name: "B", level: 3, focus: true },
        { id: "z", name: "Z", level: 0 },
      ),
      now,
      new Set(["a"]),
    );
    expect(next).toEqual({ a: entry(3, 10, 14), b: entry(3, 0, 9) });
  });

  it("leaves level-0 (never taught) skills out of the schedule", () => {
    const next = scheduleSkills(
      { z: entry(0, 0, 1) },
      mapOf({ id: "a", name: "A", level: 1 }, { id: "z", name: "Z", level: 0, focus: true }),
      now,
      new Set(["z"]),
    );
    expect(Object.keys(next)).toEqual(["a"]);
  });

  it("drops entries for skills no longer in the map", () => {
    const next = scheduleSkills(
      { a: entry(1, 0, 1), gone: entry(1, 0, 1) },
      mapOf({ id: "a", name: "A", level: 1 }),
      now,
    );
    expect(Object.keys(next)).toEqual(["a"]);
  });
});

describe("dueQueue", () => {
  const course = (id: string, topic: string, skills: Skill[]): SessionSummary => ({
    meta: {
      id,
      topic,
      target: 4,
      kind: "course",
      createdAt: at(0),
      lastActiveAt: at(0),
      status: "active",
    },
    map: { topic, target: 4, skills },
  });

  const sessions = [
    course("s1", "SQL", [
      { id: "a", name: "A", level: 2 },
      { id: "b", name: "B", level: 3 },
      { id: "z", name: "Z", level: 0 },
    ]),
    course("s2", "TCP", [{ id: "c", name: "C", level: 4 }]),
  ];
  const review = {
    s1: { a: entry(2, 0, 3), b: entry(3, 0, 10), z: entry(0, 0, 1) },
    s2: { c: entry(4, 0, 2) },
    unknown: { x: entry(2, 0, 1) },
  };

  it("lists skills already due, soonest first, with names and topics", () => {
    expect(dueQueue(review, sessions, new Date(at(3)))).toEqual([
      { sessionId: "s2", topic: "TCP", skillId: "c", skillName: "C", level: 4, dueAt: at(2) },
      { sessionId: "s1", topic: "SQL", skillId: "a", skillName: "A", level: 2, dueAt: at(3) },
    ]);
  });

  it("leaves out skills due later, even within the next day", () => {
    expect(dueQueue(review, sessions, new Date(at(2.5))).map((d) => d.skillId)).toEqual(["c"]);
  });

  it.each([
    { case: "reached level 1", prev: undefined, level: 1 as const },
    { case: "dropped to level 2", prev: entry(4, -8, 0), level: 2 as const },
  ])("does not list a skill that just $case until a day later", ({ prev, level }) => {
    const skill: Skill = { id: "a", name: "A", level };
    const sql = course("s1", "SQL", [skill]);
    const schedule = scheduleSkills(prev && { a: prev }, sql.map!, T0);
    expect(schedule.a?.dueAt).toBe(at(1));
    const state = { s1: schedule };
    expect(dueQueue(state, [sql], new Date(T0.getTime() + 1000))).toEqual([]);
    expect(dueQueue(state, [sql], new Date(at(1)))).toMatchObject([{ skillId: "a", level }]);
  });

  it("is empty when nothing is due", () => {
    expect(dueQueue(review, sessions, new Date(at(0)))).toEqual([]);
  });
});

describe("quizzedSkills", () => {
  const answer: StoredEvent = { type: "user-answer", text: "x", at: at(0) };
  const end: StoredEvent = { type: "turn-end" };
  const mapEvent = (...focus: string[]): StoredEvent => ({
    type: "skill-map",
    map: mapOf(
      ...["a", "b", "c"].map((id) => ({
        id,
        name: id,
        level: 2 as const,
        focus: focus.includes(id),
      })),
    ),
  });

  it("is empty before the learner has answered anything", () => {
    expect(quizzedSkills([answer, mapEvent("a"), end])).toEqual(new Set());
  });

  it("counts the skill focused when the learner answered", () => {
    expect(quizzedSkills([answer, mapEvent("a"), end, answer])).toEqual(new Set(["a"]));
  });

  it("accumulates every skill focused across the maps of one turn", () => {
    const history = [answer, mapEvent("a"), mapEvent("b"), end, answer];
    expect(quizzedSkills(history)).toEqual(new Set(["a", "b"]));
  });

  it("accumulates across turns that sent no map, keeping the standing focus", () => {
    const history = [answer, mapEvent("a"), end, answer, end, answer];
    expect(quizzedSkills(history)).toEqual(new Set(["a"]));
  });

  it("forgets skills a later map already credited", () => {
    expect(quizzedSkills([answer, mapEvent("a"), end, answer, mapEvent("b")])).toEqual(new Set());
    const history = [answer, mapEvent("a"), end, answer, mapEvent("b"), end, answer];
    expect(quizzedSkills(history)).toEqual(new Set(["b"]));
  });
});
