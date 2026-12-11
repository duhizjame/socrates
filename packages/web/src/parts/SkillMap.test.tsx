import type { SkillMap as SkillMapData } from "@socrates/protocol";
import { render, screen, within } from "@testing-library/preact";
import { describe, expect, it } from "vitest";
import { masteryPercent } from "../lib/skills.js";
import { SkillMap } from "./SkillMap.js";

/** The canvas's board A map: 14 of 24 target levels → 58%. */
const map: SkillMapData = {
  topic: "SQL window functions",
  target: 4,
  skills: [
    { id: "partition", name: "PARTITION BY basics", level: 4 },
    { id: "ranking", name: "Ranking functions", level: 3 },
    { id: "running", name: "Running totals / ORDER BY", level: 2, focus: true, note: "Start" },
    { id: "frames", name: "Frame clauses (ROWS / RANGE)", level: 1 },
    { id: "lag", name: "LAG / LEAD", level: 1 },
    { id: "vs", name: "Windows vs GROUP BY", level: 3 },
  ],
  misconceptions: ["Thinks ROWS and RANGE frames are interchangeable."],
};

describe("masteryPercent", () => {
  it("measures levels against the target, capping skills above it", () => {
    expect(masteryPercent(map)).toBe(58);
    expect(masteryPercent({ ...map, skills: [{ id: "a", name: "A", level: 5 }], target: 4 })).toBe(
      100,
    );
    expect(masteryPercent({ ...map, skills: [{ id: "a", name: "A", level: 0 }] })).toBe(0);
  });
});

describe("SkillMap", () => {
  it("shows the overall percentage", () => {
    render(<SkillMap map={map} />);
    expect(screen.getByText("58%")).toBeTruthy();
  });

  it("renders a five-segment bar per skill with its level filled", () => {
    render(<SkillMap map={map} />);
    const row = screen.getByText("Running totals / ORDER BY").closest("li")!;
    expect(within(row).getByText("2/5")).toBeTruthy();
    const bar = within(row).getByRole("img", { name: "Level 2 of 5" });
    const segs = bar.querySelectorAll(".seg");
    expect(segs).toHaveLength(5);
    expect([...segs].map((s) => s.classList.contains("is-filled"))).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it("marks the focus skill, due reviews and skills at the target", () => {
    render(<SkillMap map={map} dueSkillIds={new Set(["ranking"])} />);
    const focus = screen.getByText("Running totals / ORDER BY").closest("li")!;
    expect(focus.classList.contains("is-focus")).toBe(true);
    expect(within(focus).getByText("Current focus")).toBeTruthy();

    const ranking = screen.getByText("Ranking functions").closest("li")!;
    expect(within(ranking).getByText("Spaced review due")).toBeTruthy();

    const partition = screen.getByText("PARTITION BY basics").closest("li")!;
    expect(within(partition).getByText("Independent")).toBeTruthy();

    const lag = screen.getByText("LAG / LEAD").closest("li")!;
    expect(lag.querySelector(".skill-tag")).toBeNull();
  });

  it("lists misconceptions, and leaves the section out when there are none", () => {
    const { rerender } = render(<SkillMap map={map} />);
    expect(screen.getByText("Misconceptions seen")).toBeTruthy();
    expect(screen.getByText("Thinks ROWS and RANGE frames are interchangeable.")).toBeTruthy();
    rerender(<SkillMap map={{ ...map, misconceptions: [] }} />);
    expect(screen.queryByText("Misconceptions seen")).toBeNull();
  });
});

describe("SkillMap misconceptions", () => {
  it("leaves out whitespace-only misconceptions", () => {
    render(<SkillMap map={{ ...map, misconceptions: [""] }} />);
    expect(screen.queryByText("Misconceptions seen")).toBeNull();
  });
});
