import type { DueItem } from "@socrates/protocol";
import { isSessionId } from "../store/store.js";

/** Topic of every mixed-review session. */
export const REVIEW_TOPIC = "Mixed review";

/** Most skills drilled in one mixed review (the soonest due). */
export const MAX_REVIEW_SKILLS = 12;

/** A course skill's id inside a mixed review: `"<sessionId>:<skillId>"` (spec §4). */
export const reviewSkillId = (sessionId: string, skillId: string) => `${sessionId}:${skillId}`;

/** The course and skill a review skill id names, or null if it is not namespaced. */
export function parseReviewSkillId(id: string): { sessionId: string; skillId: string } | null {
  const colon = id.indexOf(":");
  if (colon < 0) return null;
  const sessionId = id.slice(0, colon);
  const skillId = id.slice(colon + 1);
  return isSessionId(sessionId) && skillId ? { sessionId, skillId } : null;
}

/** The first input of a mixed-review session (spec §4 "Mixed review"). */
export function reviewPrompt(due: readonly DueItem[]): string {
  const lines = due.map(
    (d) =>
      `- "${reviewSkillId(d.sessionId, d.skillId)}" · ${d.skillName} · course "${d.topic}" · level ${d.level}/5`,
  );
  return [
    "Review drill: a mixed spaced review of skills I learned in earlier courses. This is " +
      "not a new course, so skip the diagnostic and do not teach ahead. The skills due:",
    lines.join("\n"),
    "Interleave the courses; quiz without warning, one question at a time, and only " +
      "re-teach when an answer shows a gap. Report levels with update_skill_map using " +
      'exactly these skill ids and names (topic "Mixed review", target 5): send every ' +
      "skill above with its current level, raise, hold or drop a level after each answer, " +
      "and mark the skill you are about to quiz with focus: true. Finish when every skill " +
      "has been tested once.",
  ].join("\n\n");
}
