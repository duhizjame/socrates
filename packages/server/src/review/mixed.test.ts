import type { DueItem } from "@socrates/protocol";
import { describe, expect, it } from "vitest";
import { parseReviewSkillId, reviewPrompt, reviewSkillId } from "./mixed.js";

const COURSE_A = "11111111-1111-4111-8111-111111111111";
const COURSE_B = "22222222-2222-4222-8222-222222222222";

const item = (sessionId: string, topic: string, skillId: string, level: 1 | 2 | 3): DueItem => ({
  sessionId,
  topic,
  skillId,
  skillName: `Skill ${skillId}`,
  level,
  dueAt: "2026-12-10T00:00:00.000Z",
});

describe("review skill ids", () => {
  it("namespaces a course skill id and parses it back", () => {
    const id = reviewSkillId(COURSE_A, "window-frames");
    expect(id).toBe(`${COURSE_A}:window-frames`);
    expect(parseReviewSkillId(id)).toEqual({ sessionId: COURSE_A, skillId: "window-frames" });
  });

  it("keeps colons inside the skill id", () => {
    expect(parseReviewSkillId(`${COURSE_A}:ns:skill`)).toEqual({
      sessionId: COURSE_A,
      skillId: "ns:skill",
    });
  });

  it.each(["window-frames", ":skill", `${COURSE_A}:`, "not-a-uuid:skill"])("rejects %s", (id) =>
    expect(parseReviewSkillId(id)).toBeNull(),
  );
});

describe("reviewPrompt", () => {
  const due = [item(COURSE_A, "SQL", "joins", 2), item(COURSE_B, "TCP", "cwnd", 3)];
  const prompt = reviewPrompt(due);

  it("lists every due skill with its namespaced id, name, course topic and level", () => {
    expect(prompt).toContain(`"${COURSE_A}:joins" · Skill joins · course "SQL" · level 2/5`);
    expect(prompt).toContain(`"${COURSE_B}:cwnd" · Skill cwnd · course "TCP" · level 3/5`);
  });

  it("asks for an unannounced one-at-a-time drill reported with the given ids", () => {
    expect(prompt).toMatch(/^Review drill/);
    expect(prompt).toContain("quiz without warning, one question at a time");
    expect(prompt).toContain("update_skill_map");
    expect(prompt).toContain("exactly these skill ids");
    expect(prompt).toContain("mark the skill you are about to quiz with focus: true");
  });
});
