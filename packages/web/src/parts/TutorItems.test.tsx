import { render, screen } from "@testing-library/preact";
import { describe, expect, it } from "vitest";
import { TutorItems } from "./TutorItems.js";

describe("TutorItems", () => {
  it("renders an error's detail in a collapsible block", () => {
    const { container } = render(
      <TutorItems
        items={[
          { type: "error", message: "claude exited with code 1", detail: "stderr: boom", seq: 0 },
        ]}
      />,
    );
    expect(screen.getByText(/Turn failed: claude exited with code 1/)).toBeTruthy();
    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details!.textContent).toContain("stderr: boom");
  });

  it("renders an error without detail as one line", () => {
    const { container } = render(
      <TutorItems items={[{ type: "error", message: "cancelled", seq: 0 }]} />,
    );
    expect(screen.getByText("Turn cancelled.")).toBeTruthy();
    expect(container.querySelector("details")).toBeNull();
  });
});

describe("TutorItems keys", () => {
  it("keeps a lesson's frame when items before it regroup", () => {
    const lesson = {
      type: "lesson",
      lesson: { title: "L", html: "<p>l</p>" },
      seq: 2,
    } as const;
    const text = { type: "text", text: "Intro", seq: 0 } as const;
    const tool = { type: "tool-activity", tool: "WebSearch", summary: "q", seq: 1 } as const;
    const { container, rerender } = render(<TutorItems items={[text, lesson]} />);
    const frame = container.querySelector("iframe");
    expect(frame).not.toBeNull();
    rerender(<TutorItems items={[text, tool, lesson]} />);
    expect(container.querySelector("iframe")).toBe(frame);
  });
});
