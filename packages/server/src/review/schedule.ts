import type {
  DueItem,
  ReviewEntry,
  ReviewState,
  SessionSummary,
  SkillLevel,
  SkillMap,
} from "@socrates/protocol";

/** Days until the next review, by level (spec §3 "review"). */
export const INTERVAL_DAYS = [1, 1, 2, 4, 8, 16] as const;

const DAY_MS = 86_400_000;
const addDays = (now: Date, days: number) => new Date(now.getTime() + days * DAY_MS).toISOString();

type SkillSchedule = Record<string, ReviewEntry>;

/**
 * New review entries for one course after its map changed. A skill counts as tested when
 * its level rose, or held while it was the focus or was drilled in a mixed review
 * (`drilled` ids); tested skills are due after the interval for their level, and a drop
 * is due tomorrow. Untested skills keep their entry; skills missing from the map are
 * dropped, so pass the course's full map.
 */
export function scheduleSkills(
  previous: SkillSchedule | undefined,
  map: SkillMap,
  now: Date,
  drilled: ReadonlySet<string> = new Set(),
): SkillSchedule {
  const tested = (level: SkillLevel, days: number): ReviewEntry => ({
    level,
    lastTestedAt: now.toISOString(),
    dueAt: addDays(now, days),
  });
  const next: SkillSchedule = {};
  for (const skill of map.skills) {
    const prev = previous?.[skill.id];
    const held = prev && skill.level === prev.level;
    next[skill.id] =
      held && !skill.focus && !drilled.has(skill.id)
        ? prev
        : tested(skill.level, prev && skill.level < prev.level ? 1 : INTERVAL_DAYS[skill.level]);
  }
  return next;
}

/**
 * Skills due within the next day across all courses, soonest first. Level-0 skills
 * (never taught) and entries whose course or skill no longer exists are left out.
 */
export function dueQueue(review: ReviewState, sessions: SessionSummary[], now: Date): DueItem[] {
  const horizon = addDays(now, 1);
  const items: DueItem[] = [];
  for (const { meta, map } of sessions) {
    if (meta.kind !== "course" || !map) continue;
    for (const skill of map.skills) {
      const entry = review[meta.id]?.[skill.id];
      if (!entry || entry.level === 0 || entry.dueAt > horizon) continue;
      items.push({
        sessionId: meta.id,
        topic: meta.topic,
        skillId: skill.id,
        skillName: skill.name,
        level: entry.level,
        dueAt: entry.dueAt,
      });
    }
  }
  return items.sort((a, b) => a.dueAt.localeCompare(b.dueAt));
}
