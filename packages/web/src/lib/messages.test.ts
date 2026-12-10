import type { StoredEvent } from "@socrates/protocol";
import { describe, expect, it } from "vitest";
import { toMessages } from "./messages.js";

const AT = "2026-12-10T10:00:00.000Z";

describe("toMessages", () => {
  it("alternates user answers and merged tutor output, dropping turn-end", () => {
    const events: StoredEvent[] = [
      { type: "user-answer", text: "Teach me", at: AT },
      { type: "tool-activity", tool: "Skill", summary: "socratic-tutor" },
      { type: "question", question: { id: "q", kind: "open", prompt: "Why?" } },
      { type: "text", text: "Answer above." },
      { type: "turn-end" },
      { type: "user-answer", text: "Because", at: AT },
      { type: "error", message: "cancelled" },
    ];
    const msgs = toMessages(events);
    expect(msgs.map((m) => m.from)).toEqual(["user", "tutor", "user", "tutor"]);
    expect(msgs[1]).toMatchObject({ from: "tutor", parts: events.slice(1, 4) });
    expect(new Set(msgs.map((m) => m.key)).size).toBe(4);
  });
});
