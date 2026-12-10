import type { StoredEvent } from "@socrates/protocol";
import type { CellItem } from "./cells.js";

export type TutorPart = CellItem | Extract<StoredEvent, { type: "question" }>;

export type ChatMessage =
  | { key: string; from: "user"; text: string; at: string }
  | { key: string; from: "tutor"; parts: TutorPart[] };

/** Chat view: the same events as a flat list, consecutive tutor output in one message. */
export function toMessages(events: readonly StoredEvent[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  events.forEach((event, i) => {
    if (event.type === "turn-end") return;
    if (event.type === "user-answer") {
      out.push({ key: `m-${i}`, from: "user", text: event.text, at: event.at });
      return;
    }
    const last = out.at(-1);
    if (last?.from === "tutor") last.parts.push(event);
    else out.push({ key: `m-${i}`, from: "tutor", parts: [event] });
  });
  return out;
}
