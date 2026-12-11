import { useMemo } from "preact/hooks";
import { toMessages, type TutorPart } from "../lib/messages.js";
import { useViewScroll } from "../lib/scroll.js";
import type { CellItem } from "../lib/cells.js";
import { COMMANDS } from "../parts/CommandChips.js";
import { Composer } from "../parts/Composer.js";
import { Markdown } from "../parts/Markdown.js";
import { SkillMap } from "../parts/SkillMap.js";
import { TutorItems } from "../parts/TutorItems.js";
import type { ViewProps } from "./NotebookView.js";

function Avatar() {
  return (
    <div class="chat-avatar" aria-hidden="true">
      S
    </div>
  );
}

/** Tutor parts in order; questions render as their prompt, the rest via TutorItems. */
function TutorParts({ parts }: { parts: TutorPart[] }) {
  const out = [];
  let run: CellItem[] = [];
  const flush = () => {
    if (run.length) out.push(<TutorItems key={run[0]!.seq} items={run} />);
    run = [];
  };
  for (const part of parts) {
    if (part.type === "question") {
      flush();
      out.push(
        <div key={part.seq} class="chat-question">
          <span class="chat-question-label">Question · {part.question.kind}</span>
          <Markdown class="prose" text={part.question.prompt} />
        </div>,
      );
    } else run.push(part);
  }
  flush();
  return <>{out}</>;
}

/** Chat view (board A): flat message list with the skill map in a side panel. */
export function ChatView({ session, dueSkillIds }: ViewProps) {
  const { events, turnRunning, liveText, map, meta } = session;
  const messages = useMemo(() => toMessages(events), [events]);
  useViewScroll(`${meta!.id}:chat`, [events.length, liveText]);

  return (
    <div class="chat-layout">
      <main class="chat-main">
        <div class="chat-column">
          <ol class="chat-list" aria-label="Conversation">
            {messages.map((m) =>
              m.from === "user" ? (
                <li key={m.key} class="chat-user" data-scroll-anchor="learner">
                  {m.text}
                </li>
              ) : (
                <li key={m.key} class="chat-tutor" data-scroll-anchor="tutor">
                  <Avatar />
                  <div class="chat-tutor-body">
                    <TutorParts parts={m.parts} />
                  </div>
                </li>
              ),
            )}
            {turnRunning && liveText && (
              <li class="chat-tutor chat-live" aria-live="polite" data-scroll-anchor="tutor">
                <Avatar />
                <div class="chat-tutor-body">
                  <Markdown class="prose" text={liveText} />
                </div>
              </li>
            )}
          </ol>
          <div class="chat-composer">
            <Composer
              variant="chat"
              enterToSend
              chips={COMMANDS}
              running={turnRunning}
              error={session.error}
              rejected={session.rejected}
              onSend={session.send}
              onCancel={session.cancel}
              onRetry={session.retry}
              draft={session.draft}
              retryText={session.retryText}
            />
          </div>
        </div>
      </main>
      <aside class="chat-side">
        {map ? (
          <SkillMap map={map} dueSkillIds={dueSkillIds} />
        ) : (
          <div class="skill-map">
            <h2 class="section-label">Skill map</h2>
            <p class="rail-empty">The skill map appears after the diagnostic places you.</p>
          </div>
        )}
      </aside>
    </div>
  );
}
