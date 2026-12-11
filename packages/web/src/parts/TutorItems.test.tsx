import { render, screen } from "@testing-library/preact";
import { describe, expect, it } from "vitest";
import { TutorItems } from "./TutorItems.js";

describe("TutorItems", () => {
  it("renders an error's detail in a collapsible block", () => {
    const { container } = render(
      <TutorItems
        items={[{ type: "error", message: "claude exited with code 1", detail: "stderr: boom" }]}
      />,
    );
    expect(screen.getByText(/Turn failed: claude exited with code 1/)).toBeTruthy();
    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details!.textContent).toContain("stderr: boom");
  });

  it("renders an error without detail as one line", () => {
    const { container } = render(<TutorItems items={[{ type: "error", message: "cancelled" }]} />);
    expect(screen.getByText("Turn cancelled.")).toBeTruthy();
    expect(container.querySelector("details")).toBeNull();
  });
});
