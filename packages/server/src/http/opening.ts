import type { SessionMeta } from "@socrates/protocol";

/**
 * Leading phrasing a learner may type around a topic ("I want to master …", "teach me
 * about …"). The verb is only stripped after such a lead-in, so topics that merely start
 * with one ("Master theorem", "Learning theory") stay whole.
 */
const LEAD_IN =
  /^(?:please[,\s]+)?(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:(?:i\s+(?:really\s+)?(?:want|need|would like|wanna)|i'd like|i'm (?:trying|going))\s+to\s+(?:master|learn|understand|study|get good at)|(?:help me|let me)\s+(?:master|learn|understand|study|get good at)|teach me)\s+(?:about\s+)?/i;

/** The course title for what the learner typed: the topic without lead-in or end punctuation. */
export function courseTopic(raw: string): string {
  const trimmed = raw.trim();
  const topic = trimmed
    .replace(LEAD_IN, "")
    .replace(/[\s.!?]+$/, "")
    .trim();
  return topic || trimmed;
}

/** The first input of a new course (spec §4 "New course"), sent as a synthetic answer. */
export function openingPrompt(meta: Pick<SessionMeta, "topic" | "target" | "contextDir">): string {
  const ask = `Teach me ${meta.topic}. Target level ${meta.target}/5.`;
  return meta.contextDir ? `${ask} Use the folder ${meta.contextDir} as read-only context.` : ask;
}
