import type { Skill, SkillMap } from "@socrates/protocol";

/** Overall progress: levels summed against the target, each skill capped at the target. */
export function masteryPercent(map: SkillMap): number {
  const reached = map.skills.reduce((sum, s) => sum + Math.min(s.level, map.target), 0);
  return Math.round((reached / (map.skills.length * map.target)) * 100);
}

export type SkillTag = { label: string; tone: "focus" | "review" | "ok" } | null;

/** The marker under a skill: focus first, then a due review, then reaching the target. */
export function skillTag(skill: Skill, target: number, due: boolean): SkillTag {
  if (skill.focus) return { label: "Current focus", tone: "focus" };
  if (due) return { label: "Spaced review due", tone: "review" };
  if (skill.level >= 5) return { label: "Can teach it", tone: "ok" };
  if (skill.level >= target) return { label: "Independent", tone: "ok" };
  return null;
}

/** The skill being taught: the one marked focus, else the first below the target. */
export function focusSkill(map: SkillMap): Skill | null {
  return map.skills.find((s) => s.focus) ?? map.skills.find((s) => s.level < map.target) ?? null;
}

/** The map's misconceptions worth showing: trimmed, blank ones dropped. */
export function seenMisconceptions(map: SkillMap): string[] {
  return (map.misconceptions ?? []).map((m) => m.trim()).filter(Boolean);
}
