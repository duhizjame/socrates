import type { SkillMap, StoredEvent } from "@socrates/protocol";
import { render, screen } from "@testing-library/preact";
import { describe, expect, it } from "vitest";
import type { SessionHandle } from "../lib/useSession.js";
import { NotebookView } from "./NotebookView.js";

const AT = "2026-12-10T10:00:00.000Z";

function session(over: Partial<SessionHandle> = {}): SessionHandle {
  return {
    status: "ready",
    loadError: null,
    meta: {
      id: "nb",
      topic: "SQL window functions",
      target: 4,
      kind: "course",
      createdAt: AT,
      lastActiveAt: AT,
      status: "active",
    },
    map: null,
    events: [],
    liveText: "",
    turnRunning: false,
    rejected: null,
    draft: null,
    retryText: null,
    error: null,
    send: () => {},
    cancel: () => {},
    retry: () => {},
    ...over,
  };
}

const view = (over: Partial<SessionHandle> = {}) =>
  render(<NotebookView session={session(over)} dueSkillIds={new Set()} />);

const map = (over: Partial<SkillMap> = {}): SkillMap => ({
  topic: "SQL",
  target: 4,
  skills: [
    { id: "a", name: "Partitions", level: 4 },
    { id: "b", name: "Frames", level: 2, focus: true },
  ],
  ...over,
});

const question: StoredEvent = {
  type: "question",
  question: { id: "q1", kind: "predict", prompt: "What does it return?" },
};

describe("NotebookView chapter title", () => {
  it("shows the focus skill's next level", () => {
    view({ map: map() });
    expect(screen.getByText("Chapter 2 · level 2 → 3")).toBeTruthy();
  });

  it("says the course is complete once every skill reached the target, focus or not", () => {
    view({
      map: map({
        skills: [
          { id: "a", name: "Partitions", level: 4 },
          { id: "b", name: "Frames", level: 4, focus: true },
        ],
      }),
    });
    expect(screen.getByText("Course complete")).toBeTruthy();
    expect(screen.queryByText(/level 4 → 5/)).toBeNull();
  });

  it("never shows a step past level 5, nor past the target for a focus already there", () => {
    view({
      map: map({
        skills: [
          { id: "a", name: "Partitions", level: 5, focus: true },
          { id: "b", name: "Frames", level: 1 },
        ],
      }),
    });
    expect(screen.queryByText(/5 → 5/)).toBeNull();
    expect(screen.getByText("Chapter 1 · level 5 · target reached")).toBeTruthy();
  });
});

describe("NotebookView misconceptions", () => {
  it("leaves out whitespace-only misconceptions", () => {
    view({ map: map({ misconceptions: ["", "  "] }) });
    expect(screen.queryByText("Misconceptions seen")).toBeNull();
  });

  it("lists real ones", () => {
    view({ map: map({ misconceptions: [" Mixes ROWS and RANGE ", ""] }) });
    expect(screen.getByText("Misconceptions seen")).toBeTruthy();
    expect(screen.getAllByText("Mixes ROWS and RANGE")).toHaveLength(1);
  });
});

describe("NotebookView composer", () => {
  it("sits inside the active question cell", () => {
    view({ events: [question, { type: "turn-end" }] });
    const box = screen.getByLabelText("Your turn");
    const cell = box.closest("section");
    expect(cell?.getAttribute("aria-label")).toBe("Question cell");
    expect(cell?.textContent).toContain("What does it return?");
  });

  it("sits after the cells while a turn runs", () => {
    view({
      events: [question, { type: "turn-end" }, { type: "user-answer", text: "x", at: AT }],
      turnRunning: true,
    });
    const box = screen.getByLabelText("Your turn");
    expect(box.closest("section")).toBeNull();
  });
});
