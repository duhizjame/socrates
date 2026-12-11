import { describe, expect, it } from "vitest";
import {
  ClientMessage,
  fitsUtf8Bytes,
  CreateSessionRequest,
  Lesson,
  LESSON_HTML_MAX_BYTES,
  Question,
  ServerMessage,
  SessionMeta,
  SkillMap,
  StoredEvent,
  TutorEvent,
} from "./index.js";

const map = {
  topic: "SQL window functions",
  target: 4,
  skills: [
    { id: "partition", name: "PARTITION BY", level: 2, focus: true },
    { id: "frames", name: "Frame clauses", level: 0, note: "not yet seen" },
  ],
  misconceptions: ["thinks ROW_NUMBER is deterministic without ORDER BY"],
};

describe("SkillMap", () => {
  it("parses a valid map", () => {
    expect(SkillMap.parse(map)).toEqual(map);
  });

  it("rejects level 6", () => {
    const bad = { ...map, skills: [{ id: "x", name: "X", level: 6 }] };
    expect(SkillMap.safeParse(bad).success).toBe(false);
  });

  it("rejects non-integer levels", () => {
    const bad = { ...map, skills: [{ id: "x", name: "X", level: 2.5 }] };
    expect(SkillMap.safeParse(bad).success).toBe(false);
  });

  it("rejects empty skills", () => {
    expect(SkillMap.safeParse({ ...map, skills: [] }).success).toBe(false);
  });

  it("rejects duplicate skill ids", () => {
    const dup = { ...map, skills: [map.skills[0], map.skills[0]] };
    expect(SkillMap.safeParse(dup).success).toBe(false);
  });

  it("rejects targets other than 4 or 5", () => {
    expect(SkillMap.safeParse({ ...map, target: 3 }).success).toBe(false);
  });
});

describe("Lesson", () => {
  it("parses a small lesson", () => {
    expect(Lesson.safeParse({ title: "Frames", html: "<table></table>" }).success).toBe(true);
  });

  it("accepts html at exactly the byte limit", () => {
    const html = "a".repeat(LESSON_HTML_MAX_BYTES);
    expect(Lesson.safeParse({ title: "Big", html }).success).toBe(true);
  });

  it("rejects html over 200 KB", () => {
    const html = "a".repeat(LESSON_HTML_MAX_BYTES + 1);
    expect(Lesson.safeParse({ title: "Too big", html }).success).toBe(false);
  });

  it("accepts multibyte html under the limit and counts surrogate pairs as 4 bytes", () => {
    expect(
      Lesson.safeParse({ title: "é", html: "é".repeat(LESSON_HTML_MAX_BYTES / 2) }).success,
    ).toBe(true);
    const emoji = "😀".repeat(LESSON_HTML_MAX_BYTES / 4);
    expect(Lesson.safeParse({ title: "emoji", html: emoji }).success).toBe(true);
    expect(Lesson.safeParse({ title: "emoji", html: emoji + "a" }).success).toBe(false);
  });

  it("counts bytes, not characters", () => {
    // "é" is two bytes in UTF-8
    const html = "é".repeat(LESSON_HTML_MAX_BYTES / 2 + 1);
    expect(Lesson.safeParse({ title: "Multibyte", html }).success).toBe(false);
  });
});

describe("Question", () => {
  it("parses each kind", () => {
    for (const kind of ["open", "predict", "explain", "find-flaw", "apply", "exercise"]) {
      expect(Question.safeParse({ id: "q1", kind, prompt: "Why?" }).success).toBe(true);
    }
  });

  it("rejects an unknown kind and an empty prompt", () => {
    expect(Question.safeParse({ id: "q1", kind: "quiz", prompt: "Why?" }).success).toBe(false);
    expect(Question.safeParse({ id: "q1", kind: "open", prompt: "" }).success).toBe(false);
  });
});

describe("TutorEvent", () => {
  const samples: unknown[] = [
    { type: "user-answer", text: "hi", at: "2026-12-10T10:00:00.000Z" },
    { type: "text-delta", text: "Hel" },
    { type: "text", text: "Hello" },
    { type: "skill-map", map },
    { type: "lesson", lesson: { title: "t", html: "<p>x</p>" } },
    { type: "question", question: { id: "q", kind: "open", prompt: "?" } },
    { type: "tool-activity", tool: "Bash", summary: "ls" },
    { type: "turn-end", costUsd: 0.01, durationMs: 1200 },
    { type: "turn-end" },
    { type: "error", message: "boom", detail: "stderr" },
  ];

  it.each(samples)("parses %j", (sample) => {
    expect(TutorEvent.safeParse(sample).success).toBe(true);
  });

  it("rejects unknown types and nested invalid payloads", () => {
    expect(TutorEvent.safeParse({ type: "nope" }).success).toBe(false);
    expect(TutorEvent.safeParse({ type: "skill-map", map: { ...map, skills: [] } }).success).toBe(
      false,
    );
  });
});

describe("ws messages", () => {
  it("parses client messages", () => {
    expect(ClientMessage.safeParse({ type: "answer", sessionId: "s", text: "x" }).success).toBe(
      true,
    );
    expect(ClientMessage.safeParse({ type: "cancel", sessionId: "s" }).success).toBe(true);
    expect(ClientMessage.safeParse({ type: "start", sessionId: "s" }).success).toBe(true);
    expect(ClientMessage.safeParse({ type: "answer", sessionId: "s", text: "" }).success).toBe(
      false,
    );
  });

  it("parses server messages", () => {
    const event = { type: "event", sessionId: "s", event: { type: "text", text: "x" } };
    expect(ServerMessage.safeParse({ ...event, seq: 0 }).success).toBe(true);
    expect(ServerMessage.safeParse(event).success).toBe(false); // seq is required
    expect(ServerMessage.safeParse({ ...event, seq: -1 }).success).toBe(false);
    expect(ServerMessage.safeParse({ ...event, seq: 1.5 }).success).toBe(false);
    expect(
      ServerMessage.safeParse({ type: "rejected", sessionId: "s", reason: "turn running" }).success,
    ).toBe(true);
  });
});

describe("SessionMeta", () => {
  it("parses a course meta", () => {
    const meta = {
      id: "0b8f5c9e-1c1a-4c43-9a59-6c1f0f1d2a3b",
      topic: "SQL",
      target: 4,
      kind: "course",
      createdAt: "2026-12-10T10:00:00.000Z",
      lastActiveAt: "2026-12-10T10:00:00.000Z",
      status: "active",
    };
    expect(SessionMeta.parse(meta)).toEqual(meta);
    expect(SessionMeta.parse({ ...meta, contextDir: "/tmp/repo" })).toEqual({
      ...meta,
      contextDir: "/tmp/repo",
    });
    expect(SessionMeta.safeParse({ ...meta, contextDir: "   " }).success).toBe(false);
    expect(SessionMeta.parse({ ...meta, cliStarted: true })).toEqual({ ...meta, cliStarted: true });
  });

  it("validates CreateSessionRequest with optional contextDir", () => {
    expect(CreateSessionRequest.parse({ topic: "SQL", target: 4 })).toEqual({
      topic: "SQL",
      target: 4,
    });
    expect(CreateSessionRequest.parse({ topic: "SQL", target: 5, contextDir: " ~/repo " })).toEqual(
      { topic: "SQL", target: 5, contextDir: "~/repo" },
    );
    expect(
      CreateSessionRequest.safeParse({ topic: "SQL", target: 4, contextDir: "  " }).success,
    ).toBe(false);
  });
});

describe("fitsUtf8Bytes", () => {
  const bytes = (s: string) => new TextEncoder().encode(s).byteLength;
  const max = LESSON_HTML_MAX_BYTES;
  const pad = (s: string, total: number) => "a".repeat(total - bytes(s)) + s;

  it.each([
    ["lone high surrogates", "\uD800".repeat(10)],
    ["a lone high surrogate last", "\uD800"],
    ["high surrogate before a non-surrogate", "\uD800a\uD800é"],
    ["lone low surrogates", "\uDC00\uDC00"],
    ["valid pairs", "😀😀"],
    ["two-byte chars", "éé"],
  ])("matches TextEncoder to the byte near the lesson limit: %s", (_, tail) => {
    for (const total of [max - 1, max, max + 1]) {
      const text = pad(tail, total);
      expect(bytes(text)).toBe(total);
      expect(fitsUtf8Bytes(text, max)).toBe(total <= max);
    }
  });

  it("counts unpaired high surrogates as 3 bytes each, not 4 per two code units", () => {
    const text = "\uD800".repeat(101); // 303 bytes once encoded
    expect(fitsUtf8Bytes(text, 300)).toBe(false);
    expect(fitsUtf8Bytes(text, 303)).toBe(true);
  });
});

describe("synthetic user answers", () => {
  const at = "2026-12-10T10:00:00.000Z";
  it("accepts synthetic: true and old answers without it, nothing else", () => {
    expect(StoredEvent.safeParse({ type: "user-answer", text: "x", at }).success).toBe(true);
    expect(
      StoredEvent.safeParse({ type: "user-answer", text: "x", at, synthetic: true }).data,
    ).toEqual({ type: "user-answer", text: "x", at, synthetic: true });
    expect(
      StoredEvent.safeParse({ type: "user-answer", text: "x", at, synthetic: false }).success,
    ).toBe(false);
  });
});
