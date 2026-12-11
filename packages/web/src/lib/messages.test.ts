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

describe("toMessages synthetic prompts", () => {
  it("shows no bubble for synthetic or legacy opening prompts", () => {
    const events: StoredEvent[] = [
      { type: "user-answer", text: "Review drill: …", at: AT },
      { type: "error", message: "usage limit" },
      { type: "user-answer", text: "Review drill: …", at: AT, synthetic: true },
      { type: "text", text: "Q?" },
      { type: "turn-end" },
      { type: "user-answer", text: "A", at: AT },
    ];
    const msgs = toMessages(events);
    expect(msgs.map((m) => m.from)).toEqual(["tutor", "tutor", "user"]);
    expect(msgs[0]).toMatchObject({ parts: [events[1]] });
    expect(msgs[1]).toMatchObject({ parts: [events[3]] });
  });
});
