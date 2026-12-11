import { describe, expect, it } from "vitest";
import { courseTopic, openingPrompt } from "./opening.js";

describe("courseTopic", () => {
  it.each([
    ["SQL window functions", "SQL window functions"],
    ["  I want to master Rust ownership.  ", "Rust ownership"],
    ["I'd like to learn about Bayesian priors", "Bayesian priors"],
    ["teach me TCP congestion control!", "TCP congestion control"],
    ["Please help me understand monads", "monads"],
    ["Can you teach me how to cook risotto?", "how to cook risotto"],
    ["Master theorem", "Master theorem"],
    ["Learning theory", "Learning theory"],
    ["I want to learn", "I want to learn"],
  ])("%j → %j", (raw, topic) => {
    expect(courseTopic(raw)).toBe(topic);
  });
});

describe("openingPrompt", () => {
  it("asks for the course at its target level, with the context folder when set", () => {
    expect(openingPrompt({ topic: "Rust ownership", target: 4 })).toBe(
      "Teach me Rust ownership. Target level 4/5.",
    );
    expect(openingPrompt({ topic: "X", target: 5, contextDir: "/p" })).toBe(
      "Teach me X. Target level 5/5. Use the folder /p as read-only context.",
    );
  });
});
