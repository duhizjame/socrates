import type { Skill, SkillMap } from "@socrates/protocol";
import type { Store } from "../store/store.js";
import { parseReviewSkillId, reviewSkillId } from "./mixed.js";
import { scheduleSkills } from "./schedule.js";

/**
 * Lock key for a course's schedule: held across each update of its map.json together with
 * its review.json entries, so a course turn and a review write-back cannot interleave (one's
 * map with the other's schedule).
 */
const scheduleLock = (courseId: string) => `schedule:${courseId}`;

/**
 * A course turn's new skill map: stores it and reschedules the course, as one update. Skills
 * in `drilled` (quizzed since the last map) count as tested even if their level held.
 */
export function applyCourseMap(
  store: Store,
  id: string,
  map: SkillMap,
  now: Date,
  drilled: ReadonlySet<string> = new Set(),
) {
  return store.exclusive(scheduleLock(id), async () => {
    await store.writeMap(id, map);
    await Promise.all([
      store.updateReview((state) => ({
        ...state,
        [id]: scheduleSkills(state[id], map, now, drilled),
      })),
      syncStatus(store, id, map),
    ]);
  });
}

/** Deletes a session (see `Store.deleteSession`) once no schedule update of it is running. */
export function deleteSession(store: Store, id: string): Promise<void> {
  return store.exclusive(scheduleLock(id), () => store.deleteSession(id));
}

/** A course is mastered while every skill is at its target (100% mastery). */
const isMastered = (map: SkillMap) => map.skills.every((s) => s.level >= map.target);

/** Keeps the course's `status` in step with its map: `mastered`, or `active` again. */
async function syncStatus(store: Store, id: string, map: SkillMap) {
  const status = isMastered(map) ? "mastered" : "active";
  if ((await store.getMeta(id))?.status !== status) await store.updateMeta(id, { status });
}

/**
 * Writes a mixed review's skill map back to its source courses (spec §4 "Mixed review"):
 * each skill id `"<sessionId>:<skillId>"` names a course skill, whose level is copied into
 * that course's map.json and rescheduled in review.json. Skills in `drilled` (review skill
 * ids just quizzed) count as tested even if their level held. Ids that name no course
 * skill are logged and ignored.
 */
export async function writeBackReviewMap(
  store: Store,
  map: SkillMap,
  drilled: ReadonlySet<string>,
  now: Date,
  log: (message: string) => void,
): Promise<void> {
  const bySource = new Map<string, Map<string, Skill>>();
  for (const skill of map.skills) {
    const ref = parseReviewSkillId(skill.id);
    if (!ref) {
      log(`review: skill id "${skill.id}" is not "<sessionId>:<skillId>"; ignored`);
      continue;
    }
    const reviewed = bySource.get(ref.sessionId) ?? new Map<string, Skill>();
    bySource.set(ref.sessionId, reviewed.set(ref.skillId, skill));
  }
  await Promise.all(
    [...bySource].map(([id, reviewed]) => writeBackCourse(store, id, reviewed, drilled, now, log)),
  );
}

async function writeBackCourse(
  store: Store,
  id: string,
  reviewed: Map<string, Skill>,
  drilledIds: ReadonlySet<string>,
  now: Date,
  log: (message: string) => void,
) {
  const meta = await store.getMeta(id);
  if (meta?.kind !== "course") {
    log(`review: ${id} is not a course; ${reviewed.size} skill(s) ignored`);
    return;
  }
  await store.exclusive(scheduleLock(id), () =>
    writeBackLocked(store, id, reviewed, drilledIds, now, log),
  );
}

async function writeBackLocked(
  store: Store,
  id: string,
  reviewed: Map<string, Skill>,
  drilledIds: ReadonlySet<string>,
  now: Date,
  log: (message: string) => void,
) {
  const map = await store.updateMap(id, (current) => ({
    ...current,
    skills: current.skills.map((s) => {
      const level = reviewed.get(s.id)?.level;
      return level === undefined ? s : { ...s, level };
    }),
  }));
  const known = new Set(map?.skills.map((s) => s.id));
  for (const skillId of reviewed.keys()) {
    if (!known.has(skillId)) log(`review: course ${id} has no skill "${skillId}"; ignored`);
  }
  if (!map) return;

  const drilled = new Set(
    [...reviewed.keys()].filter((skillId) => drilledIds.has(reviewSkillId(id, skillId))),
  );
  await Promise.all([
    store.updateReview((state) => ({
      ...state,
      [id]: scheduleSkills(state[id], map, now, drilled),
    })),
    syncStatus(store, id, map),
  ]);
}
