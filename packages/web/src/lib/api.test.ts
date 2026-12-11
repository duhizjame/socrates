import type { ServerMessage } from "@socrates/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, createApi, createSocket } from "./api.js";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(data: unknown) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }
}

const answer = (sessionId = "s") => ({ type: "answer", sessionId, text: "hi" }) as const;
const event = { type: "event", sessionId: "s", seq: 0, event: { type: "text", text: "x" } };

describe("createSocket", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  /** Backoff without jitter (random() = 1): 100, 200, 400 … capped at 1000. */
  const make = (random = () => 1) =>
    createSocket("ws://x/api/ws", {
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      minDelayMs: 100,
      maxDelayMs: 1000,
      random,
    });
  const latest = () => FakeWebSocket.instances.at(-1)!;

  it("connects on first subscribe and queues sends until open", () => {
    const socket = make();
    expect(FakeWebSocket.instances).toHaveLength(0);
    socket.subscribe(() => {});
    const ws = FakeWebSocket.instances[0]!;
    socket.send({ type: "cancel", sessionId: "s" });
    expect(ws.sent).toEqual([]);
    ws.open();
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([{ type: "cancel", sessionId: "s" }]);
  });

  it("connects on send even before anyone subscribes", () => {
    const socket = make();
    socket.send(answer());
    expect(FakeWebSocket.instances).toHaveLength(1);
    latest().open();
    expect(latest().sent.map((s) => JSON.parse(s))).toEqual([answer()]);
  });

  it("delivers valid server messages and skips malformed or invalid ones", () => {
    const socket = make();
    const got: ServerMessage[] = [];
    socket.subscribe((m) => got.push(m));
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.receive("not json");
    ws.receive({ type: "event", sessionId: "s", event: { type: "text", text: "x" } }); // no seq
    ws.receive({ type: "event", sessionId: "s", seq: 0, event: { type: "nope" } });
    ws.receive(event);
    expect(got).toEqual([event]);
  });

  it("reconnects after a drop and tells subscribers", () => {
    const socket = make();
    const onReconnect = vi.fn();
    socket.subscribe(() => {}, onReconnect);
    FakeWebSocket.instances[0]!.open();
    FakeWebSocket.instances[0]!.close();
    vi.advanceTimersByTime(100);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(onReconnect).not.toHaveBeenCalled();
    FakeWebSocket.instances[1]!.open();
    expect(onReconnect).toHaveBeenCalledOnce();
  });

  /** Fails `n` connection attempts in a row and measures the wait before each retry. */
  function failAttempts(n: number) {
    const delays: number[] = [];
    for (let i = 0; i < n; i++) {
      const count = FakeWebSocket.instances.length;
      latest().close();
      let waited = 0;
      while (FakeWebSocket.instances.length === count) {
        vi.advanceTimersByTime(50);
        waited += 50;
      }
      delays.push(waited);
    }
    return delays;
  }

  it("backs off exponentially up to the cap, and resets once connected", () => {
    const socket = make();
    socket.subscribe(() => {});
    expect(failAttempts(6)).toEqual([100, 200, 400, 800, 1000, 1000]);
    latest().open();
    expect(failAttempts(2)).toEqual([100, 200]);
  });

  it("jitters each delay between half and all of the backoff, never below the minimum", () => {
    const socket = make(() => 0.5);
    socket.subscribe(() => {});
    expect(failAttempts(6)).toEqual([100, 150, 300, 600, 750, 750]);
  });

  it("fails queued answers with a rejection when the connection attempt fails", () => {
    const socket = make();
    const got: ServerMessage[] = [];
    socket.subscribe((m) => got.push(m));
    socket.send(answer("a"));
    socket.send({ type: "cancel", sessionId: "b" });
    latest().close();
    expect(got).toEqual([
      { type: "rejected", sessionId: "a", reason: expect.stringMatching(/server/) },
    ]);
    vi.advanceTimersByTime(100);
    latest().open();
    expect(latest().sent).toEqual([]); // nothing stale is sent later
  });

  it("fails a queued start like an answer, so a bootstrap retry never soft-locks", () => {
    const socket = make();
    const got: ServerMessage[] = [];
    socket.subscribe((m) => got.push(m));
    socket.send({ type: "start", sessionId: "a" });
    latest().close();
    expect(got).toEqual([{ type: "rejected", sessionId: "a", reason: expect.any(String) }]);
  });

  it("retries at once when sending while waiting to reconnect", () => {
    const socket = make();
    socket.subscribe(() => {});
    latest().open();
    latest().close();
    socket.send(answer());
    expect(FakeWebSocket.instances).toHaveLength(2);
    latest().open();
    expect(latest().sent.map((s) => JSON.parse(s))).toEqual([answer()]);
  });

  it("withdraws a queued answer", () => {
    const socket = make();
    socket.subscribe(() => {});
    socket.send(answer("a"));
    socket.send(answer("b"));
    expect(socket.unqueue("a")).toBe(true);
    expect(socket.unqueue("a")).toBe(false);
    latest().open();
    expect(latest().sent.map((s) => JSON.parse(s))).toEqual([answer("b")]);
    expect(socket.unqueue("b")).toBe(false); // already sent
  });

  it("reports its status", () => {
    const socket = make();
    expect(socket.status()).toBe("idle");
    socket.subscribe(() => {});
    expect(socket.status()).toBe("connecting");
    latest().open();
    expect(socket.status()).toBe("open");
    latest().close();
    expect(socket.status()).toBe("offline");
  });

  it("closes for good", () => {
    const socket = make();
    const got: unknown[] = [];
    socket.subscribe((m) => got.push(m));
    const ws = latest();
    ws.open();
    socket.close();
    expect(ws.readyState).toBe(3);
    vi.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(socket.status()).toBe("closed");
    socket.send(answer());
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(got).toEqual([{ type: "rejected", sessionId: "s", reason: expect.any(String) }]);
  });

  it("stops receiving after unsubscribe", () => {
    const socket = make();
    const got: unknown[] = [];
    const off = socket.subscribe((m) => got.push(m));
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    off();
    ws.receive({ type: "rejected", sessionId: "s", reason: "x" });
    expect(got).toEqual([]);
  });
});

const meta = {
  id: "0b8f5c9e-1c1a-4c43-9a59-6c1f0f1d2a3b",
  topic: "Rust",
  target: 5,
  kind: "course",
  createdAt: "2026-12-10T10:00:00.000Z",
  lastActiveAt: "2026-12-10T10:00:00.000Z",
  status: "active",
};

describe("createApi", () => {
  it("fetches JSON and posts new sessions", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify(meta), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });
    const api = createApi("", fetchImpl as unknown as typeof fetch);
    expect(await api.listSessions()).toEqual([]);
    expect(await api.createSession({ topic: "Rust", target: 5 })).toEqual(meta);
    expect(fetchImpl).toHaveBeenLastCalledWith("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic: "Rust", target: 5 }),
    });
  });

  it("starts a mixed review", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(meta), { status: 201 }));
    const api = createApi("", fetchImpl as unknown as typeof fetch);
    expect(await api.startReview()).toEqual(meta);
    expect(fetchImpl).toHaveBeenCalledWith("/api/reviews", { method: "POST" });
  });

  it("deletes a session", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const api = createApi("", fetchImpl as unknown as typeof fetch);
    await expect(api.deleteSession("a/b")).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledWith("/api/sessions/a%2Fb", { method: "DELETE" });
  });

  it("validates responses against the protocol schemas", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify([{ meta: {} }])));
    const api = createApi("", fetchImpl as unknown as typeof fetch);
    const err = await api.listSessions().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 200, message: expect.stringMatching(/invalid response/) });
  });

  it("throws ApiError with the status and server message", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ error: "unknown session" }), { status: 404 }),
    );
    const api = createApi("", fetchImpl as unknown as typeof fetch);
    const err = await api.getSession("x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, message: "unknown session" });
    expect(fetchImpl).toHaveBeenCalledWith("/api/sessions/x", undefined);
  });
});
