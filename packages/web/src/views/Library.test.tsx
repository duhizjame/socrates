import type { ClientMessage, SessionMeta, SessionSummary } from "@socrates/protocol";
import { fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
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

const review: SessionSummary = {
  meta: {
    ...course.meta,
    id: "r1",
    topic: "Mixed review",
    target: 5,
    kind: "review",
  },
  map: null,
};

afterEach(() => vi.unstubAllGlobals());

function setup(over: Partial<Api> = {}) {
  const sent: ClientMessage[] = [];
  const socket: TutorSocket = {
    send: (m) => void sent.push(m),
    unqueue: () => false,
    subscribe: () => () => {},
    status: () => "open",
    close() {},
  };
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
    deleteSession: vi.fn().mockResolvedValue(undefined),
    startReview: vi.fn().mockResolvedValue({
      ...course.meta,
      id: "review-id",
      topic: "Mixed review",
      kind: "review",
    }),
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

  it("starts a course with an optional context folder and displays it on course cards", async () => {
    const { api, sent } = setup({
      listSessions: vi.fn().mockResolvedValue([
        {
          ...course,
          meta: { ...course.meta, contextDir: "/Users/me/projects/rust-app" },
        },
      ]),
      createSession: vi.fn().mockResolvedValue({
        ...course.meta,
        id: "ctx-id",
        topic: "Architecture",
        contextDir: "/Users/me/projects/my-app",
      }),
    });
    expect(await screen.findByText("/Users/me/projects/rust-app")).toBeTruthy();

    const contextInput = screen.getByLabelText("Context folder (optional)") as HTMLInputElement;
    expect(contextInput.placeholder).toMatch(/never modif/);
    expect(contextInput.placeholder).toContain("tutor-data/");

    fireEvent.input(screen.getByLabelText("Topic"), { target: { value: "Architecture" } });
    fireEvent.input(screen.getByLabelText("Context folder (optional)"), {
      target: { value: "  ~/projects/my-app  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start diagnostic" }));
    await waitFor(() => expect(location.pathname).toBe("/s/ctx-id"));
    expect(api.createSession).toHaveBeenCalledWith({
      topic: "Architecture",
      target: 4,
      contextDir: "~/projects/my-app",
    });
    expect(sent).toEqual([
      {
        type: "answer",
        sessionId: "ctx-id",
        text: "Teach me Architecture. Target level 4/5. Use the folder /Users/me/projects/my-app as read-only context.",
      },
    ]);
  });

  it("does not start without a topic", () => {
    const { api } = setup();
    const start = screen.getByRole("button", { name: "Start diagnostic" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.submit(start.closest("form")!);
    expect(api.createSession).not.toHaveBeenCalled();
  });

  it("runs a mixed review: starts it on the server and opens it in Notebook view", async () => {
    const { api, sent } = setup();
    const run = await screen.findByRole("button", { name: "Run a mixed review" });
    await waitFor(() => expect((run as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(run);
    await waitFor(() => expect(location.pathname).toBe("/s/review-id"));
    expect(location.search).toBe("");
    expect(api.startReview).toHaveBeenCalledOnce();
    // The server sends the review's first input itself.
    expect(sent).toEqual([]);
  });

  it("starts only one mixed review on a double-click", async () => {
    let resolve!: (meta: SessionMeta) => void;
    const { api } = setup({
      startReview: vi.fn(() => new Promise<SessionMeta>((r) => (resolve = r))),
    });
    const run = await screen.findByRole("button", { name: "Run a mixed review" });
    await waitFor(() => expect((run as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(run);
    fireEvent.click(run);
    resolve({ ...review.meta });
    await waitFor(() => expect(location.pathname).toBe("/s/r1"));
    expect(api.startReview).toHaveBeenCalledOnce();
  });

  it("lists an active mixed review to resume or delete, and no course card for it", async () => {
    vi.stubGlobal("confirm", () => true);
    const { api } = setup({ listSessions: vi.fn().mockResolvedValue([course, review]) });
    const resume = await screen.findByRole("link", { name: /Resume mixed review/ });
    expect(resume.getAttribute("href")).toBe("/s/r1");
    expect(screen.queryByText("Mixed review", { selector: ".course-name" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Delete mixed review" }));
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: /Resume mixed review/ })).toBeNull(),
    );
    expect(api.deleteSession).toHaveBeenCalledWith("r1");
  });

  it("deletes a course after confirmation, and keeps it when cancelled", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const { api } = setup();
    const del = await screen.findByRole("button", { name: "Delete course Rust ownership" });
    fireEvent.click(del);
    expect(api.deleteSession).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    fireEvent.click(del);
    await waitFor(() =>
      expect(screen.queryByText("Rust ownership", { selector: ".course-name" })).toBeNull(),
    );
    expect(api.deleteSession).toHaveBeenCalledWith("c1");
    // Its due skills leave the queue too.
    await waitFor(() => expect(api.dueReviews).toHaveBeenCalledTimes(2));
  });

  it("disables the mixed review when nothing is due", async () => {
    setup({ dueReviews: vi.fn().mockResolvedValue([]) });
    expect(await screen.findByText(/Nothing due/)).toBeTruthy();
    const run = screen.getByRole("button", { name: "Run a mixed review" }) as HTMLButtonElement;
    expect(run.disabled).toBe(true);
  });

  it("shows why a mixed review could not start", async () => {
    setup({ startReview: vi.fn().mockRejectedValue(new Error("nothing is due for review")) });
    const run = await screen.findByRole("button", { name: "Run a mixed review" });
    await waitFor(() => expect((run as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(run);
    expect((await screen.findByRole("alert")).textContent).toContain("nothing is due for review");
    expect((run as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows a banner with login and token-fallback guidance when the CLI is not ready", async () => {
    setup({ health: vi.fn().mockResolvedValue({ ok: false, message: "not logged in" }) });
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("not logged in");
    expect(banner.textContent).toContain("claude /login");
    expect(banner.textContent).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(banner.textContent).toContain("claude setup-token");
    expect(banner.textContent).toContain(".env");
  });

  it("reports a missing CLI binary without login guidance", async () => {
    setup({
      health: vi.fn().mockResolvedValue({
        ok: false,
        harness: "claude",
        reason: "not-found",
        message: "claude CLI not found: claude",
      }),
    });
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("claude CLI not found: claude");
    expect(banner.textContent).toMatch(/install/i);
    expect(banner.textContent).not.toContain("claude /login");
    expect(banner.textContent).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("gives agy login guidance only for a logged-out agy", async () => {
    setup({
      health: vi.fn().mockResolvedValue({
        ok: false,
        harness: "agy",
        reason: "logged-out",
        message: "The agy CLI is not logged in. Run `agy login` on the host and restart.",
      }),
    });
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("The agy CLI is not ready");
    expect(banner.textContent).toContain("agy login");
    expect(banner.textContent).not.toContain("claude /login");
  });

  it("displays the active harness name in the status badge", async () => {
    setup({
      health: vi.fn().mockResolvedValue({ ok: true, harness: "agy", version: "1.5.28" }),
    });
    expect(await screen.findByText("agy 1.5.28 · local CLI")).toBeTruthy();
  });
});
