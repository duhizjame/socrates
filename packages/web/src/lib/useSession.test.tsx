import type {
  ClientMessage,
  ServerMessage,
  SessionDetail,
  SkillMap,
  TutorEvent,
} from "@socrates/protocol";
import { act, renderHook, waitFor } from "@testing-library/preact";
import type { ComponentChildren } from "preact";
import { describe, expect, it, vi } from "vitest";
import type { Api, TutorSocket } from "./api.js";
import { ServicesProvider } from "./services.js";
import { useSession } from "./useSession.js";

const ID = "s1";
const AT = "2026-12-10T10:00:00.000Z";
const map: SkillMap = {
  topic: "SQL",
  target: 4,
  skills: [{ id: "a", name: "A", level: 1, focus: true }],
};

function detail(over: Partial<SessionDetail> = {}): SessionDetail {
  return {
    meta: {
      id: ID,
      topic: "SQL",
      target: 4,
      kind: "course",
      createdAt: AT,
      lastActiveAt: AT,
      status: "active",
    },
    map: null,
    events: [],
    turnRunning: false,
    ...over,
  };
}

/** A socket the test drives: `emit` delivers a server message, `sent` records client ones. */
function mockSocket() {
  const listeners = new Set<(m: ServerMessage) => void>();
  const reconnects = new Set<() => void>();
  const sent: ClientMessage[] = [];
  const socket: TutorSocket = {
    send: (m) => void sent.push(m),
    subscribe(listener, onReconnect) {
      listeners.add(listener);
      if (onReconnect) reconnects.add(onReconnect);
      return () => {
        listeners.delete(listener);
        if (onReconnect) reconnects.delete(onReconnect);
      };
    },
  };
  const emit = (event: TutorEvent, sessionId = ID) =>
    act(() => listeners.forEach((l) => l({ type: "event", sessionId, event })));
  const reject = (reason: string) =>
    act(() => listeners.forEach((l) => l({ type: "rejected", sessionId: ID, reason })));
  const reconnect = () => act(() => reconnects.forEach((r) => r()));
  return { socket, sent, emit, reject, reconnect, listeners };
}

function mockApi(...details: SessionDetail[]) {
  const getSession = vi.fn<Api["getSession"]>();
  for (const d of details) getSession.mockResolvedValueOnce(d);
  getSession.mockResolvedValue(details.at(-1) ?? detail());
  const api = { getSession } as unknown as Api;
  return { api, getSession };
}

async function setup(details: SessionDetail[] = [detail()]) {
  const sock = mockSocket();
  const { api, getSession } = mockApi(...details);
  const wrapper = ({ children }: { children?: ComponentChildren }) => (
    <ServicesProvider value={{ api, socket: sock.socket }}>{children}</ServicesProvider>
  );
  const hook = renderHook(() => useSession(ID), { wrapper });
  await waitFor(() => expect(hook.result.current.status).toBe("ready"));
  return { ...sock, getSession, hook, current: () => hook.result.current };
}

describe("useSession", () => {
  it("loads the session over HTTP", async () => {
    const events = [{ type: "user-answer", text: "hi", at: AT } as const];
    const { current, getSession } = await setup([detail({ map, events })]);
    expect(getSession).toHaveBeenCalledWith(ID);
    expect(current().meta?.topic).toBe("SQL");
    expect(current().map).toEqual(map);
    expect(current().events).toEqual(events);
    expect(current().turnRunning).toBe(false);
  });

  it("reports a missing session", async () => {
    const sock = mockSocket();
    const getSession = vi.fn().mockRejectedValue(Object.assign(new Error("404"), { status: 404 }));
    const wrapper = ({ children }: { children?: ComponentChildren }) => (
      <ServicesProvider value={{ api: { getSession } as unknown as Api, socket: sock.socket }}>
        {children}
      </ServicesProvider>
    );
    const hook = renderHook(() => useSession(ID), { wrapper });
    await waitFor(() => expect(hook.result.current.status).toBe("missing"));
  });

  it("merges live events and tracks the running turn", async () => {
    const { current, emit } = await setup();
    emit({ type: "user-answer", text: "go", at: AT });
    expect(current().turnRunning).toBe(true);
    emit({ type: "skill-map", map });
    expect(current().map).toEqual(map);
    emit({ type: "question", question: { id: "q", kind: "open", prompt: "Why?" } });
    expect(current().events.map((e) => e.type)).toEqual(["user-answer", "skill-map", "question"]);
    emit({ type: "turn-end", costUsd: 0.1 });
    expect(current().turnRunning).toBe(false);
    expect(current().events.at(-1)).toEqual({ type: "turn-end", costUsd: 0.1 });
  });

  it("accumulates text deltas into a live block until the completed text arrives", async () => {
    const { current, emit } = await setup();
    emit({ type: "user-answer", text: "go", at: AT });
    emit({ type: "text-delta", text: "Hel" });
    emit({ type: "text-delta", text: "lo" });
    expect(current().liveText).toBe("Hello");
    expect(current().events.some((e) => (e as TutorEvent).type === "text-delta")).toBe(false);
    emit({ type: "text", text: "Hello" });
    expect(current().liveText).toBe("");
    expect(current().events.at(-1)).toEqual({ type: "text", text: "Hello" });
  });

  it("clears the live block when the turn ends with an error", async () => {
    const { current, emit } = await setup();
    emit({ type: "user-answer", text: "go", at: AT });
    emit({ type: "text-delta", text: "Hal" });
    emit({ type: "error", message: "cancelled" });
    expect(current().liveText).toBe("");
    expect(current().turnRunning).toBe(false);
    expect(current().error?.message).toBe("cancelled");
  });

  it("ignores other sessions' events", async () => {
    const { current, emit } = await setup();
    emit({ type: "text", text: "elsewhere" }, "other");
    expect(current().events).toEqual([]);
  });

  it("sends an answer and locks until the server confirms or rejects", async () => {
    const { current, sent, reject } = await setup();
    act(() => current().send("  my answer  "));
    expect(sent).toEqual([{ type: "answer", sessionId: ID, text: "my answer" }]);
    expect(current().turnRunning).toBe(true);
    act(() => current().send("again"));
    expect(sent).toHaveLength(1);
    reject("unknown session");
    expect(current().turnRunning).toBe(false);
    expect(current().rejected).toBe("unknown session");
  });

  it("does not send blank answers", async () => {
    const { current, sent } = await setup();
    act(() => current().send("   "));
    expect(sent).toEqual([]);
  });

  it("starts locked when the server says a turn is running", async () => {
    const { current } = await setup([detail({ turnRunning: true })]);
    expect(current().turnRunning).toBe(true);
  });

  it("cancels the running turn", async () => {
    const { current, sent, emit } = await setup();
    emit({ type: "user-answer", text: "go", at: AT });
    act(() => current().cancel());
    expect(sent).toEqual([{ type: "cancel", sessionId: ID }]);
  });

  it("retries the last answer after an error", async () => {
    const { current, sent, emit } = await setup();
    emit({ type: "user-answer", text: "first", at: AT });
    emit({ type: "error", message: "claude exited with code 1" });
    act(() => current().retry());
    expect(sent).toEqual([{ type: "answer", sessionId: ID, text: "first" }]);
  });

  it("only reports the error of the latest turn", async () => {
    const { current, emit } = await setup();
    emit({ type: "error", message: "boom" });
    expect(current().error?.message).toBe("boom");
    emit({ type: "user-answer", text: "again", at: AT });
    expect(current().error).toBeNull();
  });

  it("reloads from the server after the turn if events arrived while loading", async () => {
    const sock = mockSocket();
    let resolveFirst!: (d: SessionDetail) => void;
    const getSession = vi
      .fn<Api["getSession"]>()
      .mockReturnValueOnce(new Promise((r) => (resolveFirst = r)))
      .mockResolvedValue(
        detail({
          events: [
            { type: "user-answer", text: "go", at: AT },
            { type: "text", text: "both" },
            { type: "turn-end" },
          ],
        }),
      );
    const wrapper = ({ children }: { children?: ComponentChildren }) => (
      <ServicesProvider value={{ api: { getSession } as unknown as Api, socket: sock.socket }}>
        {children}
      </ServicesProvider>
    );
    const hook = renderHook(() => useSession(ID), { wrapper });
    await waitFor(() => expect(sock.listeners.size).toBe(1));
    sock.emit({ type: "text", text: "both" }); // may or may not be in the first GET
    await act(async () => resolveFirst(detail({ turnRunning: true })));
    expect(hook.result.current.status).toBe("ready");
    sock.emit({ type: "turn-end" });
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.result.current.events).toHaveLength(3));
    expect(hook.result.current.turnRunning).toBe(false);
  });

  it("reloads after the socket reconnects", async () => {
    const { reconnect, getSession } = await setup();
    reconnect();
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
  });
});
