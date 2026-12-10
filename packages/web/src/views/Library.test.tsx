import type { ClientMessage, SessionSummary } from "@socrates/protocol";
import { fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { describe, expect, it, vi } from "vitest";
import type { Api, TutorSocket } from "../lib/api.js";
import { ServicesProvider } from "../lib/services.js";
import { Library } from "./Library.js";

const AT = "2026-12-10T10:00:00.000Z";
const course: SessionSummary = {
  meta: {
    id: "c1",
    topic: "Rust ownership",
    target: 4,
    kind: "course",
    createdAt: AT,
    lastActiveAt: AT,
    status: "active",
  },
  map: {
    topic: "Rust ownership",
    target: 4,
    skills: [
      { id: "borrow", name: "Borrowing", level: 2 },
      { id: "move", name: "Moves", level: 4 },
    ],
  },
};

function setup(over: Partial<Api> = {}) {
  const sent: ClientMessage[] = [];
  const socket: TutorSocket = { send: (m) => void sent.push(m), subscribe: () => () => {} };
  const api = {
    health: vi.fn().mockResolvedValue({ ok: true, version: "2.0.0" }),
    listSessions: vi.fn().mockResolvedValue([course]),
    dueReviews: vi.fn().mockResolvedValue([
      {
        sessionId: "c1",
        topic: "Rust ownership",
        skillId: "borrow",
        skillName: "Borrowing",
        level: 2,
        dueAt: "2020-01-01T00:00:00.000Z",
      },
    ]),
    createSession: vi.fn().mockResolvedValue({ ...course.meta, id: "new-id", topic: "TCP" }),
    ...over,
  } as unknown as Api;
  render(
    <ServicesProvider value={{ api, socket }}>
      <Library />
    </ServicesProvider>,
  );
  return { api, sent };
}

describe("Library", () => {
  it("lists courses with their progress and the due reviews", async () => {
    setup();
    expect(await screen.findByText("Rust ownership", { selector: ".course-name" })).toBeTruthy();
    expect(screen.getByText("75%", { selector: ".course-pct" })).toBeTruthy();
    expect(await screen.findByText("Borrowing")).toBeTruthy();
    expect(screen.getByText("Overdue")).toBeTruthy();
  });

  it("starts a course: creates it, sends the opening request and opens it", async () => {
    const { api, sent } = setup();
    fireEvent.input(screen.getByLabelText("Topic"), { target: { value: "  TCP  " } });
    fireEvent.click(screen.getByRole("radio", { name: /5 · can teach it/ }));
    fireEvent.click(screen.getByRole("button", { name: "Start diagnostic" }));
    await waitFor(() => expect(location.pathname).toBe("/s/new-id"));
    expect(api.createSession).toHaveBeenCalledWith({ topic: "TCP", target: 5 });
    expect(sent).toEqual([
      { type: "answer", sessionId: "new-id", text: "Teach me TCP. Target level 5/5." },
    ]);
  });

  it("does not start without a topic", () => {
    const { api } = setup();
    const start = screen.getByRole("button", { name: "Start diagnostic" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.submit(start.closest("form")!);
    expect(api.createSession).not.toHaveBeenCalled();
  });

  it("shows a banner when the CLI is not ready", async () => {
    setup({ health: vi.fn().mockResolvedValue({ ok: false, message: "not logged in" }) });
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("not logged in");
    expect(banner.textContent).toContain("claude /login");
  });
});
