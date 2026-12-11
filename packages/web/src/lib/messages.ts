import type { StoredEvent } from "@socrates/protocol";
import { isSyntheticAnswer, type CellItem, type WithSeq } from "./cells.js";

export type TutorPart = CellItem | WithSeq<Extract<StoredEvent, { type: "question" }>>;

export type ChatMessage =
  | { key: string; from: "user"; text: string; at: string }
  | { key: string; from: "tutor"; parts: TutorPart[] };

/**
 * Chat view: the same events as a flat list, consecutive tutor output in one message.
 * Synthetic prompts get no bubble, but still separate the tutor output around them.
 */
export function toMessages(events: readonly StoredEvent[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let split = false;
  events.forEach((event, i) => {
    if (event.type === "turn-end") return;
    if (isSyntheticAnswer(event, i)) {
      split = true;
      return;
    }
    if (event.type === "user-answer") {
      out.push({ key: `m-${i}`, from: "user", text: event.text, at: event.at });
      return;
    }
    const part = { ...event, seq: i };
    const last = out.at(-1);
    if (last?.from === "tutor" && !split) last.parts.push(part);
    else out.push({ key: `m-${i}`, from: "tutor", parts: [part] });
    split = false;
  });
  return out;
}
