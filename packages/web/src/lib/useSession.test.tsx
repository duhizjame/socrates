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
    nextSeq: over.nextSeq ?? over.events?.length ?? 0,
  };
}

/** A socket the test drives: `emit` delivers a server message, `sent` records client ones. */
function mockSocket() {
  const listeners = new Set<(m: ServerMessage) => void>();
  const reconnects = new Set<() => void>();
  const sent: ClientMessage[] = [];
  /** Answers the socket still holds (offline): `unqueue` can withdraw them. */
  const queued: ClientMessage[] = [];
  let offline = false;
  const socket: TutorSocket = {
    send: (m) => void (offline ? queued : sent).push(m),
    unqueue(sessionId) {
      const i = queued.findIndex((m) => m.type === "answer" && m.sessionId === sessionId);
      if (i >= 0) queued.splice(i, 1);
      return i >= 0;
    },
    status: () => (offline ? "offline" : "open"),
    close() {},
    subscribe(listener, onReconnect) {
      listeners.add(listener);
      if (onReconnect) reconnects.add(onReconnect);
      return () => {
        listeners.delete(listener);
        if (onReconnect) reconnects.delete(onReconnect);
      };
    },
  };
  /** Next stored-event seq the fake server will assign (deltas carry it unchanged). */
  let seq = 0;
  const deliver = (message: ServerMessage) => listeners.forEach((l) => l(message));
  const emit = (event: TutorEvent, sessionId = ID) =>
    act(() => {
      deliver({ type: "event", sessionId, seq, event });
      if (event.type !== "text-delta") seq++;
    });
  const setSeq = (n: number) => void (seq = n);
  const reject = (reason: string) =>
    act(() => listeners.forEach((l) => l({ type: "rejected", sessionId: ID, reason })));
  const reconnect = () => act(() => reconnects.forEach((r) => r()));
  const goOffline = () => void (offline = true);
  return { socket, sent, queued, goOffline, emit, deliver, setSeq, reject, reconnect, listeners };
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
  sock.setSeq(details[0]?.nextSeq ?? 0);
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

  it("withdraws an answer still queued offline when cancelled, unlocking at once", async () => {
    const { current, sent, queued, goOffline } = await setup();
    goOffline();
    act(() => current().send("my answer"));
    expect(current().turnRunning).toBe(true);
    act(() => current().cancel());
    expect(queued).toEqual([]);
    expect(sent).toEqual([]); // no cancel goes out for a turn that never started
    expect(current().turnRunning).toBe(false);
    expect(current().rejected).toBeNull();
  });

  it("unlocks on cancel when the answer went out but the socket has since dropped", async () => {
    const { current, sent, queued, goOffline } = await setup();
    act(() => current().send("my answer"));
    goOffline();
    act(() => current().cancel());
    expect(current().turnRunning).toBe(false);
    expect(sent).toEqual([{ type: "answer", sessionId: ID, text: "my answer" }]);
    expect(queued).toEqual([{ type: "cancel", sessionId: ID }]); // goes out on reconnect
  });

  it("stops waiting for an answer lost with a dropped socket once reconnected", async () => {
    const { current, reconnect, getSession } = await setup();
    act(() => current().send("lost"));
    reconnect();
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(current().turnRunning).toBe(false));
  });

  it("unlocks when the socket fails the queued answer", async () => {
    const { current, reject } = await setup();
    act(() => current().send("my answer"));
    reject("could not reach the server");
    expect(current().turnRunning).toBe(false);
    expect(current().rejected).toBe("could not reach the server");
  });

  it("hands a rejected answer back as a draft", async () => {
    const { current, reject } = await setup();
    act(() => current().send("my answer"));
    expect(current().draft).toBeNull();
    reject("unknown session");
    expect(current().draft?.text).toBe("my answer");
    act(() => current().send("my answer, edited"));
    expect(current().draft).toBeNull();
  });

  it("hands an answer refused because a turn runs back as a draft", async () => {
    const { current, reject } = await setup();
    act(() => current().send("my answer"));
    reject("a turn is already running");
    expect(current().draft?.text).toBe("my answer");
  });

  it("hands an answer withdrawn while offline back as a draft", async () => {
    const { current, goOffline } = await setup();
    goOffline();
    act(() => current().send("my answer"));
    act(() => current().cancel());
    expect(current().draft?.text).toBe("my answer");
  });

  it("hands an answer lost with a dropped socket back as a draft once reconnected", async () => {
    const { current, reconnect } = await setup();
    act(() => current().send("lost"));
    reconnect();
    await waitFor(() => expect(current().draft?.text).toBe("lost"));
  });

  it("keeps no draft once the server stores the answer", async () => {
    const { current, emit, reconnect, getSession } = await setup([
      detail(),
      detail({ events: [{ type: "user-answer", text: "kept", at: AT }], turnRunning: true }),
    ]);
    act(() => current().send("kept"));
    reconnect();
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(current().events).toHaveLength(1));
    expect(current().draft).toBeNull();
    emit({ type: "error", message: "boom" });
    expect(current().draft).toBeNull();
    expect(current().retryText).toBe("kept");
  });

  it("retries the last answer after an error", async () => {
    const { current, sent, emit } = await setup();
    emit({ type: "user-answer", text: "first", at: AT });
    emit({ type: "error", message: "claude exited with code 1" });
    act(() => current().retry());
    expect(sent).toEqual([{ type: "answer", sessionId: ID, text: "first" }]);
  });

  it("re-runs the bootstrap when retrying a session the learner has not answered yet", async () => {
    const { current, sent, emit } = await setup();
    emit({ type: "user-answer", text: "Teach me SQL. Target level 4/5.", at: AT, synthetic: true });
    emit({ type: "error", message: "usage limit" });
    act(() => current().retry());
    expect(sent).toEqual([{ type: "start", sessionId: ID }]);
    expect(current().turnRunning).toBe(true);
  });

  it("only reports the error of the latest turn", async () => {
    const { current, emit } = await setup();
    emit({ type: "error", message: "boom" });
    expect(current().error?.message).toBe("boom");
    emit({ type: "user-answer", text: "again", at: AT });
    expect(current().error).toBeNull();
  });

  /** Renders the hook with a GET the test resolves by hand, so ws events can race it. */
  async function setupPending() {
    const sock = mockSocket();
    const pending: Array<(d: SessionDetail) => void> = [];
    const getSession = vi.fn<Api["getSession"]>(
      () => new Promise<SessionDetail>((r) => pending.push(r)),
    );
    const wrapper = ({ children }: { children?: ComponentChildren }) => (
      <ServicesProvider value={{ api: { getSession } as unknown as Api, socket: sock.socket }}>
        {children}
      </ServicesProvider>
    );
    const hook = renderHook(() => useSession(ID), { wrapper });
    await waitFor(() => expect(sock.listeners.size).toBe(1));
    const resolve = (i: number, d: SessionDetail) => act(async () => pending[i]!(d));
    return { ...sock, getSession, hook, resolve, current: () => hook.result.current };
  }

  const answer = { type: "user-answer", text: "go", at: AT } as const;
  const question = {
    type: "question",
    question: { id: "q", kind: "open", prompt: "Why?" },
  } as const;

  it("replays mid-turn events that arrived while the GET was in flight", async () => {
    const { current, emit, setSeq, resolve, getSession } = await setupPending();
    setSeq(1); // the snapshot holds the answer; the server goes on emitting from seq 1
    emit({ type: "skill-map", map });
    emit({ type: "text-delta", text: "Hel" });
    emit({ type: "text-delta", text: "lo" });
    await resolve(0, detail({ events: [answer], turnRunning: true }));
    expect(current().events).toEqual([answer, { type: "skill-map", map }]);
    expect(current().map).toEqual(map);
    expect(current().liveText).toBe("Hello");
    expect(current().turnRunning).toBe(true);
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it("drops buffered events the snapshot already holds", async () => {
    const { current, emit, resolve } = await setupPending();
    emit(answer); // seq 0
    emit({ type: "text-delta", text: "Hi" }); // seq 1, completed by the text at seq 1
    emit({ type: "text", text: "Hi" }); // seq 1
    emit({ type: "text-delta", text: "Mo" }); // seq 2: still live
    await resolve(0, detail({ events: [answer, { type: "text", text: "Hi" }], turnRunning: true }));
    expect(current().events).toEqual([answer, { type: "text", text: "Hi" }]);
    expect(current().liveText).toBe("Mo");
  });

  it("keeps the end-of-turn question when the turn ended during the GET", async () => {
    const { current, emit, setSeq, resolve } = await setupPending();
    setSeq(1);
    emit(question);
    emit({ type: "turn-end" });
    // Snapshotted before the question was stored, and already reporting the turn over.
    await resolve(0, detail({ events: [answer], turnRunning: false }));
    expect(current().events).toEqual([answer, question, { type: "turn-end" }]);
    expect(current().turnRunning).toBe(false);
  });

  it("unlocks when a turn-end the snapshot already holds is broadcast after it", async () => {
    // The server stores turn-end, then frees the turn and broadcasts it once the CLI exits.
    const { current, deliver, resolve } = await setupPending();
    await resolve(0, detail({ events: [answer, { type: "turn-end" }], turnRunning: true }));
    expect(current().turnRunning).toBe(true);
    act(() => deliver({ type: "event", sessionId: ID, seq: 1, event: { type: "turn-end" } }));
    expect(current().turnRunning).toBe(false);
    expect(current().events).toHaveLength(2);
  });

  it("counts a stored answer the snapshot already holds as confirming ours", async () => {
    const { current, deliver, resolve, reconnect, getSession } = await setupPending();
    await resolve(0, detail());
    act(() => current().send("go"));
    reconnect();
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    // The reload snapshots the stored answer before its broadcast arrives.
    await resolve(1, detail({ events: [answer], turnRunning: true }));
    act(() => deliver({ type: "event", sessionId: ID, seq: 0, event: answer }));
    act(() => deliver({ type: "event", sessionId: ID, seq: 1, event: { type: "turn-end" } }));
    expect(current().turnRunning).toBe(false);
  });

  it("ignores a stale GET that resolves after a newer one", async () => {
    const { current, reconnect, resolve, getSession } = await setupPending();
    reconnect(); // second load while the first is still in flight
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    await resolve(1, detail({ events: [answer, question], turnRunning: false }));
    await resolve(0, detail({ events: [], turnRunning: true }));
    expect(current().events).toEqual([answer, question]);
    expect(current().turnRunning).toBe(false);
  });

  it("reloads when a live event reveals a gap", async () => {
    const { current, deliver, getSession } = await setup();
    act(() =>
      deliver({ type: "event", sessionId: ID, seq: 3, event: { type: "text", text: "x" } }),
    );
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    expect(current().events).toEqual([]);
  });

  it("ignores live events it already has", async () => {
    const { current, emit, deliver } = await setup();
    emit(answer);
    act(() => deliver({ type: "event", sessionId: ID, seq: 0, event: answer }));
    expect(current().events).toEqual([answer]);
  });

  it("reloads after the socket reconnects", async () => {
    const { reconnect, getSession } = await setup();
    reconnect();
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
  });
});
