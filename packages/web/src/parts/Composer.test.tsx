import { fireEvent, render, screen } from "@testing-library/preact";
import { describe, expect, it, vi } from "vitest";
import { COMMANDS, CommandChips } from "./CommandChips.js";
import { Composer, type ComposerProps } from "./Composer.js";

function setup(over: Partial<ComposerProps> = {}) {
  const props: ComposerProps = {
    running: false,
    error: null,
    rejected: null,
    onSend: vi.fn(),
    onCancel: vi.fn(),
    onRetry: vi.fn(),
    ...over,
  };
  render(<Composer {...props} />);
  const input = screen.getByLabelText("Your answer") as HTMLTextAreaElement;
  const submit = screen.getByRole("button", { name: /(send|submit) answer/i }) as HTMLButtonElement;
  return { props, input, submit };
}

describe("CommandChips", () => {
  it("sends each command as ordinary turn text", () => {
    const onCommand = vi.fn();
    render(<CommandChips onCommand={onCommand} />);
    expect(COMMANDS).toEqual(["Show progress", "Harder", "Easier", "Just tell me"]);
    for (const c of COMMANDS) fireEvent.click(screen.getByRole("button", { name: c }));
    expect(onCommand.mock.calls.map((c) => c[0])).toEqual([...COMMANDS]);
  });

  it("is disabled while a turn runs", () => {
    const onCommand = vi.fn();
    render(<CommandChips onCommand={onCommand} disabled />);
    const chip = screen.getByRole("button", { name: "Harder" }) as HTMLButtonElement;
    expect(chip.disabled).toBe(true);
  });

  it("can show a subset", () => {
    render(<CommandChips onCommand={() => {}} commands={["Just tell me", "Easier"]} />);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Just tell me",
      "Easier",
    ]);
  });
});

describe("Composer", () => {
  it("sends the typed answer and clears the box", () => {
    const { props, input, submit } = setup();
    expect(submit.disabled).toBe(true);
    fireEvent.input(input, { target: { value: "It keeps every row" } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(props.onSend).toHaveBeenCalledWith("It keeps every row");
    expect(input.value).toBe("");
  });

  it("does not send whitespace", () => {
    const { props, input, submit } = setup();
    fireEvent.input(input, { target: { value: "   " } });
    expect(submit.disabled).toBe(true);
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("submits with Ctrl/Cmd+Enter", () => {
    const { props, input } = setup();
    fireEvent.input(input, { target: { value: "answer" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(props.onSend).toHaveBeenCalledWith("answer");
  });

  it("submits with plain Enter only when enterToSend is set", () => {
    const { props, input } = setup();
    fireEvent.input(input, { target: { value: "answer" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("with enterToSend, Enter sends and Shift+Enter does not", () => {
    const { props, input } = setup({ enterToSend: true });
    fireEvent.input(input, { target: { value: "answer" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(props.onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith("answer");
  });

  it("is locked while a turn runs and offers Cancel", () => {
    const { props, input, submit } = setup({ running: true });
    expect(input.disabled).toBe(true);
    expect(submit.disabled).toBe(true);
    expect(screen.getByText(/tutor is thinking/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(props.onCancel).toHaveBeenCalledOnce();
  });

  it("shows the turn error with Retry and stays usable", () => {
    const { props, input } = setup({
      error: { type: "error", message: "claude exited with code 1", detail: "stderr tail" },
    });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("claude exited with code 1");
    expect(alert.textContent).toContain("stderr tail");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(props.onRetry).toHaveBeenCalledOnce();
    expect(input.disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("explains a cancelled turn", () => {
    setup({ error: { type: "error", message: "cancelled" } });
    expect(screen.getByRole("alert").textContent).toContain("Turn cancelled");
  });

  it("shows why the server rejected the answer", () => {
    setup({ rejected: "unknown session" });
    expect(screen.getByRole("alert").textContent).toContain("unknown session");
  });

  it("renders command chips that send through onSend", () => {
    const { props } = setup({ chips: ["Just tell me"] });
    fireEvent.click(screen.getByRole("button", { name: "Just tell me" }));
    expect(props.onSend).toHaveBeenCalledWith("Just tell me");
  });
});

describe("Composer drafts", () => {
  const base: ComposerProps = {
    running: false,
    error: null,
    rejected: null,
    onSend: () => {},
    onCancel: () => {},
    onRetry: () => {},
  };
  const box = () => screen.getByLabelText("Your answer") as HTMLTextAreaElement;

  it("puts a rejected answer back in the box", () => {
    const { rerender } = render(<Composer {...base} />);
    fireEvent.input(box(), { target: { value: "It keeps every row" } });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    expect(box().value).toBe("");
    rerender(<Composer {...base} running />);
    rerender(
      <Composer {...base} rejected="unknown session" draft={{ text: "It keeps every row" }} />,
    );
    expect(box().value).toBe("It keeps every row");
  });

  it("restores the returned draft when it mounts (the notebook moves the box)", () => {
    render(<Composer {...base} variant="notebook" draft={{ text: "my reasoning" }} />);
    expect((screen.getByLabelText("Your turn") as HTMLTextAreaElement).value).toBe("my reasoning");
  });

  it("never overwrites what the learner is typing", () => {
    const { rerender } = render(<Composer {...base} />);
    fireEvent.input(box(), { target: { value: "new text" } });
    rerender(<Composer {...base} draft={{ text: "old" }} />);
    expect(box().value).toBe("new text");
  });

  it("offers Edit & retry after a failed turn, loading the failed answer", () => {
    render(
      <Composer
        {...base}
        error={{ type: "error", message: "usage limit" }}
        retryText="It keeps every row"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit & retry" }));
    expect(box().value).toBe("It keeps every row");
    expect(document.activeElement).toBe(box());
  });

  it("gives each textarea its own id", () => {
    render(
      <>
        <Composer {...base} />
        <Composer {...base} />
      </>,
    );
    const ids = screen.getAllByLabelText("Your answer").map((el) => el.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("shows how to submit from the keyboard", () => {
    const { rerender } = render(<Composer {...base} enterToSend />);
    expect(box().getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(box().getAttribute("aria-describedby")!)?.textContent).toMatch(
      /Enter to send.*Shift\+Enter/,
    );
    rerender(<Composer {...base} />);
    expect(document.getElementById(box().getAttribute("aria-describedby")!)?.textContent).toMatch(
      /Ctrl\+Enter/,
    );
  });
});
