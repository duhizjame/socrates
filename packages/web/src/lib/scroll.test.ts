import { describe, expect, it } from "vitest";
import { MAX_SAVED_POSITIONS, followTop, nextAnchor, rememberPosition } from "./scroll.js";

describe("rememberPosition", () => {
  it("keeps at most MAX_SAVED_POSITIONS views, dropping the least recently scrolled", () => {
    const positions = new Map<string, number>();
    for (let i = 0; i < MAX_SAVED_POSITIONS + 10; i++) rememberPosition(positions, `s${i}`, i);
    expect(positions.size).toBe(MAX_SAVED_POSITIONS);
    expect(positions.has("s0")).toBe(false);
    expect(positions.get(`s${MAX_SAVED_POSITIONS + 9}`)).toBe(MAX_SAVED_POSITIONS + 9);
  });

  it("counts scrolling a view again as recent", () => {
    const positions = new Map<string, number>();
    rememberPosition(positions, "a", 1, 2);
    rememberPosition(positions, "b", 2, 2);
    rememberPosition(positions, "a", 3, 2);
    rememberPosition(positions, "c", 4, 2);
    expect([...positions.keys()]).toEqual(["a", "c"]);
  });
});

describe("followTop", () => {
  it("follows the bottom without an anchor", () => {
    expect(followTop(0, 1200, null)).toBe(1200);
  });

  it("stops at the top of new content taller than the viewport", () => {
    expect(followTop(100, 5000, 640)).toBe(640);
  });

  it("goes to the bottom when the new content fits", () => {
    expect(followTop(100, 500, 640)).toBe(500);
  });

  it("never scrolls back up to an anchor above the reader", () => {
    expect(followTop(900, 5000, 640)).toBe(900);
  });
});

describe("nextAnchor", () => {
  function els(...kinds: string[]) {
    return kinds.map((k) => {
      const el = document.createElement("div");
      el.dataset.scrollAnchor = k;
      return el;
    });
  }

  it("takes the first new tutor element", () => {
    const [old, a, b] = els("tutor", "tutor", "tutor");
    const seen = new WeakSet([old!]);
    expect(nextAnchor([old!, a!, b!], seen, null)).toEqual({ anchor: a, answered: false });
    expect(seen.has(b!)).toBe(true);
  });

  it("keeps the current anchor while the tutor's turn goes on", () => {
    const [cur, a] = els("tutor", "tutor");
    const seen = new WeakSet([cur!]);
    expect(nextAnchor([cur!, a!], seen, cur!)).toEqual({ anchor: cur, answered: false });
  });

  it("starts over after a new learner answer", () => {
    const [cur, answer, reply] = els("tutor", "learner", "tutor");
    const seen = new WeakSet([cur!]);
    expect(nextAnchor([cur!, answer!, reply!], seen, cur!)).toEqual({
      anchor: reply,
      answered: true,
    });
    const [cur2, answer2] = els("tutor", "learner");
    expect(nextAnchor([cur2!, answer2!], new WeakSet([cur2!]), cur2!)).toEqual({
      anchor: null,
      answered: true,
    });
  });
});
