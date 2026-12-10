import type {
  ClientMessage,
  CreateSessionRequest,
  DueItem,
  Health,
  ServerMessage,
  SessionDetail,
  SessionMeta,
  SessionSummary,
} from "@socrates/protocol";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Typed client for the server's REST routes (spec §4). */
export function createApi(base = "", fetchImpl: typeof fetch = fetch.bind(globalThis)) {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetchImpl(`${base}${path}`, init);
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message =
        body && typeof body === "object" && "error" in body ? String(body.error) : res.statusText;
      throw new ApiError(message || `HTTP ${res.status}`, res.status);
    }
    return body as T;
  }

  return {
    health: () => request<Health>("/api/health"),
    listSessions: () => request<SessionSummary[]>("/api/sessions"),
    getSession: (id: string) => request<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`),
    createSession: (req: CreateSessionRequest) =>
      request<SessionMeta>("/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
      }),
    dueReviews: () => request<DueItem[]>("/api/review/due"),
    /** Starts a mixed review of the due skills; the server sends its first input. */
    startReview: () => request<SessionMeta>("/api/reviews", { method: "POST" }),
  };
}
export type Api = ReturnType<typeof createApi>;

/** The app's one WebSocket to `/api/ws`, shared by every view. */
export interface TutorSocket {
  send(message: ClientMessage): void;
  /**
   * Receives every server message; `onReconnect` runs when the socket comes back after a
   * drop (messages may have been missed meanwhile). Returns an unsubscribe function.
   */
  subscribe(listener: (message: ServerMessage) => void, onReconnect?: () => void): () => void;
}

export interface SocketOptions {
  WebSocketImpl?: typeof WebSocket;
  reconnectMs?: number;
}

/** Connects lazily on first subscribe, queues sends until open, reconnects after drops. */
export function createSocket(url: string, opts: SocketOptions = {}): TutorSocket {
  const { WebSocketImpl = WebSocket, reconnectMs = 1000 } = opts;
  const listeners = new Set<(m: ServerMessage) => void>();
  const reconnectListeners = new Set<() => void>();
  const queue: string[] = [];
  let ws: WebSocket | null = null;
  let started = false;
  let everOpened = false;

  const connect = () => {
    const socket = new WebSocketImpl(url);
    ws = socket;
    socket.onopen = () => {
      if (everOpened) reconnectListeners.forEach((fn) => fn());
      everOpened = true;
      for (const data of queue.splice(0)) socket.send(data);
    };
    socket.onmessage = (e: MessageEvent) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(e.data)) as ServerMessage;
      } catch {
        return;
      }
      listeners.forEach((fn) => fn(message));
    };
    socket.onclose = () => {
      ws = null;
      setTimeout(connect, reconnectMs);
    };
  };

  return {
    send(message) {
      const data = JSON.stringify(message);
      if (ws && ws.readyState === WebSocketImpl.OPEN) ws.send(data);
      else queue.push(data);
    },
    subscribe(listener, onReconnect) {
      if (!started) {
        started = true;
        connect();
      }
      listeners.add(listener);
      if (onReconnect) reconnectListeners.add(onReconnect);
      return () => {
        listeners.delete(listener);
        if (onReconnect) reconnectListeners.delete(onReconnect);
      };
    },
  };
}

/** `ws(s)://<host>/api/ws` for the page's own origin. */
export function socketUrl(loc: Location = location): string {
  return `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}/api/ws`;
}
