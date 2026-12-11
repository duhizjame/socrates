import { describe, expect, it } from "vitest";
import { agoLabel, dueLabel } from "./time.js";

const now = new Date(2026, 11, 10, 12, 0, 0);
const at = (d: number, h = 12) => new Date(2026, 11, d, h).toISOString();

describe("dueLabel", () => {
  it.each([
    [at(8), "Overdue", true],
    [at(10, 9), "Due now", true],
    [at(10, 12), "Due now", true],
    [at(10, 20), "Today", true],
    [at(11, 8), "Tomorrow", false],
    [at(16), "In 6 days", false],
  ])("%s → %s", (dueAt, text, urgent) => {
    expect(dueLabel(dueAt, now)).toEqual({ text, urgent });
  });
});

describe("agoLabel", () => {
  it("counts calendar days", () => {
    expect(agoLabel(at(10, 1), now)).toBe("today");
    expect(agoLabel(at(9, 23), now)).toBe("yesterday");
    expect(agoLabel(at(7), now)).toBe("3 days ago");
  });
});
