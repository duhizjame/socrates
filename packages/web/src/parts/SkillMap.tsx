import type { SkillMap as SkillMapData } from "@socrates/protocol";
import { masteryPercent, skillTag } from "../lib/skills.js";
import { Markdown } from "./Markdown.js";
import "./SkillMap.css";

const LEVELS = [1, 2, 3, 4, 5];

/** Level bar with one segment per level 1–5. */
export function LevelBar({ level, focus }: { level: number; focus?: boolean }) {
  return (
    <div
      class={focus ? "level-bar is-focus" : "level-bar"}
      role="img"
      aria-label={`Level ${level} of 5`}
    >
      {LEVELS.map((l) => (
        <span key={l} class={l <= level ? "seg is-filled" : "seg"} />
      ))}
    </div>
  );
}

export interface SkillMapProps {
  map: SkillMapData;
  /** Skills of this course whose spaced review is due. */
  dueSkillIds?: ReadonlySet<string>;
}

/** The live skill map (spec §3): overall %, per-skill level bars, markers, misconceptions. */
export function SkillMap({ map, dueSkillIds }: SkillMapProps) {
  const pct = masteryPercent(map);
  const misconceptions = map.misconceptions?.filter((m) => m.trim()) ?? [];
  return (
    <section class="skill-map" aria-label="Skill map">
      <div class="skill-map-head">
        <div class="skill-map-title">
          <h2 class="section-label">Skill map</h2>
          <span class="skill-map-pct">{pct}%</span>
        </div>
        <div
          class="progress"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`${pct}% of target level ${map.target}`}
        >
          <div class="progress-fill" style={{ width: `${pct}%` }} />
        </div>
        <span class="skill-map-target">Target level {map.target}/5</span>
      </div>

      <ul class="skill-list">
        {map.skills.map((skill) => {
          const tag = skillTag(skill, map.target, dueSkillIds?.has(skill.id) ?? false);
          return (
            <li key={skill.id} class={skill.focus ? "skill is-focus" : "skill"} title={skill.note}>
              <div class="skill-row">
                <span class="skill-name">{skill.name}</span>
                <span class="skill-level">{skill.level}/5</span>
              </div>
              <LevelBar level={skill.level} focus={skill.focus} />
              {tag && <span class={`skill-tag tone-${tag.tone}`}>{tag.label}</span>}
            </li>
          );
        })}
      </ul>

      {misconceptions.length > 0 && (
        <div class="misconceptions">
          <h2 class="section-label">Misconceptions seen</h2>
          {misconceptions.map((m, i) => (
            <p key={i}>
              <Markdown text={m} inline />
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
