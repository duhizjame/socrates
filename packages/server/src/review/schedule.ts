import type {
  DueItem,
  ReviewEntry,
  ReviewState,
  SessionSummary,
  SkillLevel,
  SkillMap,
  StoredEvent,
} from "@socrates/protocol";

/** Days until the next review, by level (spec §3 "review"). */
export const INTERVAL_DAYS = [1, 1, 2, 4, 8, 16] as const;

const DAY_MS = 86_400_000;
const addDays = (now: Date, days: number) => new Date(now.getTime() + days * DAY_MS).toISOString();

type SkillSchedule = Record<string, ReviewEntry>;

/**
 * New review entries for one course after its map changed. A skill counts as tested when
 * its level rose, or held while it was drilled (`drilled` ids: quizzed since the last map,
 * see `quizzedSkills`); `focus` alone only marks what the tutor is about to teach. Tested
 * skills are due after the interval for their level, and a drop is due tomorrow. Untested
 * skills keep their entry; skills missing from the map, or at level 0 (never taught), get
 * none, so pass the course's full map.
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
    if (skill.level === 0) continue;
    const prev = previous?.[skill.id];
    const held = prev && skill.level === prev.level;
    next[skill.id] =
      held && !drilled.has(skill.id)
        ? prev
        : tested(skill.level, prev && skill.level < prev.level ? 1 : INTERVAL_DAYS[skill.level]);
  }
  return next;
}

/**
 * Skills the learner has been quizzed on since the session's last skill map, from its
 * history (so restarts lose nothing): at each answer, every skill a map focused during the
 * turn it answers, plus the focus still standing from earlier turns. A skill map credits
 * them, so they are not counted again until focused across another answer.
 */
export function quizzedSkills(history: readonly StoredEvent[]): Set<string> {
  let quizzed = new Set<string>();
  /** Skills focused by this turn's maps. */
  let turnFocus = new Set<string>();
  /** The latest map's focus. */
  let standing: string[] = [];
  for (const event of history) {
    if (event.type === "user-answer") {
      quizzed = new Set([...quizzed, ...turnFocus, ...standing]);
      turnFocus = new Set();
    } else if (event.type === "skill-map") {
      quizzed = new Set();
      standing = event.map.skills.filter((s) => s.focus).map((s) => s.id);
      standing.forEach((id) => turnFocus.add(id));
    }
  }
  return quizzed;
}

/**
 * Skills due by `now` across all courses, soonest first. Level-0 skills (never taught) and
 * entries whose course or skill no longer exists are left out.
 */
export function dueQueue(review: ReviewState, sessions: SessionSummary[], now: Date): DueItem[] {
  const cutoff = now.toISOString();
  const items: DueItem[] = [];
  for (const { meta, map } of sessions) {
    if (meta.kind !== "course" || !map) continue;
    for (const skill of map.skills) {
      const entry = review[meta.id]?.[skill.id];
      if (!entry || entry.level === 0 || entry.dueAt > cutoff) continue;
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
