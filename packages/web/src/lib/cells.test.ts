import type { Question, StoredEvent } from "@socrates/protocol";
import { describe, expect, it } from "vitest";
import { groupCells } from "./cells.js";

const AT = "2026-12-10T10:00:00.000Z";
const answer = (text: string): StoredEvent => ({ type: "user-answer", text, at: AT });
const text = (t: string): StoredEvent => ({ type: "text", text: t });
const q = (id: string, prompt = `Q ${id}?`): StoredEvent => ({
  type: "question",
  question: { id, kind: "predict", prompt } satisfies Question,
});
const lesson: StoredEvent = { type: "lesson", lesson: { title: "L", html: "<p>l</p>" } };
const tool: StoredEvent = { type: "tool-activity", tool: "Bash", summary: "ls" };
const end: StoredEvent = { type: "turn-end" };
const map: StoredEvent = {
  type: "skill-map",
  map: { topic: "T", target: 4, skills: [{ id: "a", name: "A", level: 1 }] },
};

describe("groupCells", () => {
  it("is empty without events", () => {
    expect(groupCells([])).toEqual({ cells: [], active: null });
  });

  it("starts a cell at each question, holding the lead-in before it and the answer after", () => {
    const { cells, active } = groupCells([
      answer("Teach me SQL"),
      tool,
      text("Let's start."),
      lesson,
      q("q1"),
      text("Answer in the panel."),
      end,
      answer("A1"),
      text("Good."),
      q("q2"),
      end,
    ]);
    expect(cells).toHaveLength(3);
    // the opening request has no prompt of its own
    expect(cells[0]).toMatchObject({ lead: [], prompt: null, answer: { text: "Teach me SQL" } });
    expect(cells[1]).toMatchObject({
      lead: [tool, text("Let's start."), lesson],
      prompt: { kind: "question", question: { id: "q1" } },
      after: [text("Answer in the panel.")],
      answer: { text: "A1" },
    });
    expect(cells[2]).toMatchObject({
      lead: [text("Good.")],
      prompt: { kind: "question", question: { id: "q2" } },
      after: [],
      answer: null,
    });
    expect(active).toBe(cells[2]);
  });

  it("hides a synthetic bootstrap prompt, and closes the cell before it on a re-run", () => {
    const synthetic: StoredEvent = {
      type: "user-answer",
      text: "Teach me SQL. Target level 4/5.",
      at: AT,
      synthetic: true,
    };
    const failed: StoredEvent = { type: "error", message: "usage limit" };
    const { cells } = groupCells([synthetic, failed, synthetic, text("Hi"), q("q1"), end]);
    expect(cells).toHaveLength(2);
    expect(cells.every((c) => c.answer === null)).toBe(true);
    expect(cells[0]).toMatchObject({ lead: [failed], prompt: null });
    expect(cells[1]).toMatchObject({ lead: [text("Hi")], prompt: { kind: "question" } });
  });

  it.each([
    ["a course", "Teach me SQL. Target level 4/5."],
    [
      "a course with a folder",
      "Teach me X. Target level 5/5. Use the folder /p as read-only context.",
    ],
    ["a mixed review", 'Review drill: a mixed spaced review…\n\n- "uuid:skill" · S'],
  ])("hides the opening prompt of %s stored before synthetic existed", (_, prompt) => {
    const { cells } = groupCells([answer(prompt), q("q1"), end, answer("A1")]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ prompt: { kind: "question" }, answer: { text: "A1" } });
  });

  it("keeps a legacy learner answer that only looks like a prompt later on", () => {
    const { cells } = groupCells([q("q1"), end, answer("Teach me SQL. Target level 4/5.")]);
    expect(cells[0]?.answer?.text).toBe("Teach me SQL. Target level 4/5.");
  });

  it("numbers question cells in order", () => {
    const { cells } = groupCells([q("a"), end, answer("1"), q("b"), end]);
    expect(cells.map((c) => c.number)).toEqual([1, 2]);
  });

  it("falls back to the last text as the prompt when a turn ends without a question", () => {
    const { cells, active } = groupCells([
      answer("Teach me"),
      text("Some context."),
      text("What do you already know?"),
      map,
      end,
    ]);
    const last = cells.at(-1)!;
    expect(last).toMatchObject({
      lead: [text("Some context.")],
      prompt: { kind: "text", text: "What do you already know?" },
      after: [map],
      answer: null,
    });
    expect(active).toBe(last);
  });

  it("applies the fallback to answered cells too", () => {
    const { cells } = groupCells([text("Thoughts?"), end, answer("Mine"), q("q1"), end]);
    expect(cells[0]).toMatchObject({
      prompt: { kind: "text", text: "Thoughts?" },
      answer: { text: "Mine" },
    });
  });

  it("has no active cell while the turn is still running", () => {
    const events = [answer("Teach me"), text("Thinking out loud")];
    expect(groupCells(events, { turnRunning: true }).active).toBeNull();
    expect(groupCells(events, { turnRunning: true }).cells.at(-1)?.prompt).toBeNull();
    const withQuestion = [answer("Teach me"), q("q1")];
    expect(groupCells(withQuestion, { turnRunning: true }).active).toBeNull();
  });

  it("has no active cell when the last cell is answered", () => {
    expect(groupCells([q("q1"), end, answer("x")]).active).toBeNull();
  });

  it("merges a question repeated with the same id into one cell", () => {
    const { cells } = groupCells([text("Correct."), q("d2", "first"), q("d2", "second"), end]);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.prompt).toEqual({
      kind: "question",
      question: { id: "d2", kind: "predict", prompt: "second" },
    });
  });

  it("closes an unanswered question when a different one follows", () => {
    const { cells, active } = groupCells([q("a"), q("b"), end]);
    expect(cells.map((c) => (c.prompt?.kind === "question" ? c.prompt.question.id : null))).toEqual(
      ["a", "b"],
    );
    expect(cells[0]!.answer).toBeNull();
    expect(active).toBe(cells[1]);
  });

  it("keeps errors in the cell where they happened", () => {
    const err: StoredEvent = { type: "error", message: "boom" };
    const { cells, active } = groupCells([q("a"), end, answer("x"), err]);
    expect(cells[1]).toMatchObject({ lead: [err], prompt: null, answer: null });
    expect(active).toBeNull();
  });

  it("gives cells stable keys", () => {
    const events = [q("a"), end, answer("x"), q("b"), end];
    const keys = groupCells(events).cells.map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(
      groupCells([...events, answer("y")])
        .cells.map((c) => c.key)
        .slice(0, 2),
    ).toEqual(keys);
  });
});
