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

describe("createSocket", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const make = () =>
    createSocket("ws://x/api/ws", {
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      reconnectMs: 100,
    });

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

  it("delivers parsed server messages and skips malformed ones", () => {
    const socket = make();
    const got: ServerMessage[] = [];
    socket.subscribe((m) => got.push(m));
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.receive("not json");
    ws.receive({ type: "event", sessionId: "s", event: { type: "text", text: "x" } });
    expect(got).toEqual([{ type: "event", sessionId: "s", event: { type: "text", text: "x" } }]);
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

describe("createApi", () => {
  it("fetches JSON and posts new sessions", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ id: "new" }), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });
    const api = createApi("", fetchImpl as unknown as typeof fetch);
    expect(await api.listSessions()).toEqual([]);
    expect(await api.createSession({ topic: "Rust", target: 5 })).toEqual({ id: "new" });
    expect(fetchImpl).toHaveBeenLastCalledWith("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic: "Rust", target: 5 }),
    });
  });

  it("starts a mixed review", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: "r" }), { status: 201 }));
    const api = createApi("", fetchImpl as unknown as typeof fetch);
    expect(await api.startReview()).toEqual({ id: "r" });
    expect(fetchImpl).toHaveBeenCalledWith("/api/reviews", { method: "POST" });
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
