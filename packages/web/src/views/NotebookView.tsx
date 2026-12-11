import type { SkillMap } from "@socrates/protocol";
import type { ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";
import { groupCells, type Cell } from "../lib/cells.js";
import { focusSkill, masteryPercent, seenMisconceptions } from "../lib/skills.js";
import type { SessionHandle } from "../lib/useSession.js";
import { useViewScroll } from "../lib/scroll.js";
import type { Command } from "../parts/CommandChips.js";
import { Composer } from "../parts/Composer.js";
import { Markdown } from "../parts/Markdown.js";
import { TutorItems } from "../parts/TutorItems.js";

const NOTEBOOK_CHIPS: readonly Command[] = ["Just tell me", "Easier", "Harder", "Show progress"];

export interface ViewProps {
  session: SessionHandle;
  dueSkillIds: ReadonlySet<string>;
}

/** Chapter rail: the skill map as a list of chapters with their levels. */
function ChapterRail({ map, due }: { map: SkillMap | null; due: ReadonlySet<string> }) {
  if (!map) {
    return (
      <nav class="rail" aria-label="Chapters">
        <div class="rail-head">Chapters</div>
        <p class="rail-empty">The skill map appears after the diagnostic places you.</p>
      </nav>
    );
  }
  const dueNames = map.skills.filter((s) => due.has(s.id)).map((s) => s.name);
  const misconceptions = seenMisconceptions(map);
  return (
    <nav class="rail" aria-label="Chapters">
      <div class="rail-head">Chapters · {masteryPercent(map)}%</div>
      <ol class="rail-list">
        {map.skills.map((s) => {
          const state = s.focus ? "is-focus" : due.has(s.id) ? "is-due" : "";
          return (
            <li key={s.id} class={`rail-item ${state}`} title={s.note}>
              <span class="rail-dot" aria-label={`level ${s.level}`}>
                {s.level}
              </span>
              <span class="rail-name">{s.name}</span>
            </li>
          );
        })}
      </ol>
      {dueNames.length > 0 && (
        <div class="rail-review">
          Spaced review due: <strong>{dueNames.join(", ")}</strong>
        </div>
      )}
      {misconceptions.length > 0 && (
        <div class="rail-misconceptions">
          <div class="rail-head">Misconceptions seen</div>
          {misconceptions.map((m, i) => (
            <p key={i}>
              <Markdown text={m} inline />
            </p>
          ))}
        </div>
      )}
    </nav>
  );
}

function ChapterTitle({ map, topic }: { map: SkillMap | null; topic: string }) {
  // A tutor may leave `focus` on a skill after the last one reached the target.
  const focus = map && masteryPercent(map) < 100 ? focusSkill(map) : null;
  if (!map || !focus) {
    return (
      <div class="nb-chapter">
        <span class="eyebrow">{map ? "Course complete" : "Diagnostic"}</span>
        <h1>{topic}</h1>
      </div>
    );
  }
  const n = map.skills.indexOf(focus) + 1;
  const step =
    focus.level >= map.target
      ? `level ${focus.level} · target reached`
      : `level ${focus.level} → ${focus.level + 1}`;
  return (
    <div class="nb-chapter">
      <span class="eyebrow">
        Chapter {n} · {step}
      </span>
      <h1>{focus.name}</h1>
    </div>
  );
}

/** One cell; `children` (the composer, for the active cell) goes inside its question. */
function NotebookCell({ cell, children }: { cell: Cell; children?: ComponentChildren }) {
  const { prompt, answer } = cell;
  return (
    <>
      {cell.lead.length > 0 && (
        <section class="nb-lead" aria-label="Lesson cell" data-scroll-anchor="tutor">
          <TutorItems items={cell.lead} />
        </section>
      )}
      {prompt && (
        <section
          class={children ? "nb-question is-active" : "nb-question"}
          aria-label="Question cell"
          data-scroll-anchor="tutor"
        >
          <div class="nb-question-body">
            <span class="nb-question-label">
              {prompt.kind === "question"
                ? `Question ${cell.number} · ${prompt.question.kind}`
                : "The tutor asks"}
            </span>
            <Markdown
              class="prose nb-prompt"
              text={prompt.kind === "question" ? prompt.question.prompt : prompt.text}
            />
            {cell.after.length > 0 && (
              <div class="nb-after">
                <TutorItems items={cell.after} textClass="nb-after-text" />
              </div>
            )}
          </div>
          {answer && (
            <div class="nb-answer" data-scroll-anchor="learner">
              <span class="nb-answer-label">You answered</span>
              {answer.text}
            </div>
          )}
          {children}
        </section>
      )}
      {!prompt && answer && (
        <p class="nb-request" data-scroll-anchor="learner">
          <span class="nb-answer-label">You</span>
          {answer.text}
        </p>
      )}
    </>
  );
}

/** Notebook view (board B): chapter rail + cells, the last open question is "Your turn". */
export function NotebookView({ session, dueSkillIds }: ViewProps) {
  const { events, turnRunning, liveText, map, meta } = session;
  const { cells, active } = useMemo(
    () => groupCells(events, { turnRunning }),
    [events, turnRunning],
  );
  useViewScroll(`${meta!.id}:notebook`, [events.length, liveText]);

  // Inside the open question it answers ("Your turn"); after the cells while a turn runs
  // or when there is nothing to answer. Moving remounts it: refused text comes back as
  // `draft`.
  const composer = (
    <Composer
      variant="notebook"
      running={turnRunning}
      error={session.error}
      rejected={session.rejected}
      chips={NOTEBOOK_CHIPS}
      onSend={session.send}
      onCancel={session.cancel}
      onRetry={session.retry}
      draft={session.draft}
      retryText={session.retryText}
    />
  );

  return (
    <div class="nb-layout">
      <aside class="rail-wrap">
        <ChapterRail map={map} due={dueSkillIds} />
      </aside>
      <main class="nb-main">
        <article class="nb-article">
          <ChapterTitle map={map} topic={meta!.topic} />
          {cells.map((cell) => (
            <NotebookCell key={cell.key} cell={cell}>
              {cell === active && composer}
            </NotebookCell>
          ))}
          {turnRunning && liveText && (
            <section class="nb-lead nb-live" aria-live="polite" data-scroll-anchor="tutor">
              <Markdown class="prose" text={liveText} />
            </section>
          )}
          {!active && composer}
        </article>
      </main>
    </div>
  );
}
