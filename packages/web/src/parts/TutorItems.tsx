import type { SkillMap } from "@socrates/protocol";
import type { CellItem } from "../lib/cells.js";
import { masteryPercent } from "../lib/skills.js";
import { LessonFrame } from "./LessonFrame.js";
import { Markdown } from "./Markdown.js";
import "./TutorItems.css";

type ToolItem = Extract<CellItem, { type: "tool-activity" }>;

/** Tool calls the tutor made (Bash, WebSearch…), collapsed into one line. */
export function ToolActivity({ items }: { items: ToolItem[] }) {
  const first = items[0]!;
  const label =
    items.length === 1 ? `${first.tool}: ${first.summary}` : `${items.length} tool calls`;
  return (
    <details class="tool-activity">
      <summary>
        <span class="tool-activity-label">{label}</span>
      </summary>
      <ul>
        {items.map((t, i) => (
          <li key={i}>
            <strong>{t.tool}</strong> <code>{t.summary}</code>
          </li>
        ))}
      </ul>
    </details>
  );
}

function MapNote({ map }: { map: SkillMap }) {
  const focus = map.skills.find((s) => s.focus);
  return (
    <p class="map-note">
      Skill map updated · {masteryPercent(map)}% toward level {map.target}
      {focus ? ` · focus: ${focus.name}` : ""}
    </p>
  );
}

type ErrorItem = Extract<CellItem, { type: "error" }>;

/** A turn's error in the history, its `detail` (e.g. the CLI's stderr) collapsed. */
function ErrorItem({ error }: { error: ErrorItem }) {
  const text = error.message === "cancelled" ? "Turn cancelled." : `Turn failed: ${error.message}`;
  if (!error.detail) return <p class="item-error">{text}</p>;
  return (
    <div class="item-error">
      <p>{text}</p>
      <details>
        <summary>Details</summary>
        <pre>{error.detail}</pre>
      </details>
    </div>
  );
}

/** Groups consecutive tool calls so a burst of them reads as one collapsed line. */
function groupTools(items: CellItem[]): (CellItem | ToolItem[])[] {
  const out: (CellItem | ToolItem[])[] = [];
  for (const item of items) {
    const prev = out.at(-1);
    if (item.type === "tool-activity") {
      if (Array.isArray(prev)) prev.push(item);
      else out.push([item]);
    } else out.push(item);
  }
  return out;
}

/** Renders tutor text, lessons, map updates, tool activity and errors in order. */
export function TutorItems({
  items,
  textClass = "prose",
}: {
  items: CellItem[];
  textClass?: string;
}) {
  return (
    <>
      {groupTools(items).map((item) => {
        // Keyed by history index, not position: a lesson's frame never reloads because
        // what precedes it regrouped.
        if (Array.isArray(item)) return <ToolActivity key={item[0]!.seq} items={item} />;
        const key = item.seq;
        switch (item.type) {
          case "text":
            return <Markdown key={key} class={textClass} text={item.text} />;
          case "lesson":
            return <LessonFrame key={key} lesson={item.lesson} />;
          case "skill-map":
            return <MapNote key={key} map={item.map} />;
          case "error":
            return <ErrorItem key={key} error={item} />;
          default:
            return null;
        }
      })}
    </>
  );
}
