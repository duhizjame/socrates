import {
  DueItem,
  Health,
  ServerMessage,
  SessionDetail,
  SessionMeta,
  SessionSummary,
  type ClientMessage,
  type CreateSessionRequest,
} from "@socrates/protocol";

/** What `request` needs of a protocol (Zod) schema. */
interface Schema<T> {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: readonly { path: PropertyKey[]; message: string }[] } };
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Typed client for the server's REST routes (spec §4); responses are validated. */
export function createApi(base = "", fetchImpl: typeof fetch = fetch.bind(globalThis)) {
  async function request<T>(path: string, schema: Schema<T>, init?: RequestInit): Promise<T> {
    const res = await fetchImpl(`${base}${path}`, init);
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message =
        body && typeof body === "object" && "error" in body ? String(body.error) : res.statusText;
      throw new ApiError(message || `HTTP ${res.status}`, res.status);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? ` at ${issue.path.map(String).join(".")}` : "";
      throw new ApiError(`invalid response from server${where}: ${issue?.message}`, res.status);
    }
    return parsed.data;
  }

  /** For routes that answer without a body (204). */
  const noContent: Schema<void> = { safeParse: () => ({ success: true, data: undefined }) };

  return {
    health: () => request("/api/health", Health),
    listSessions: () => request("/api/sessions", SessionSummary.array()),
    getSession: (id: string) => request(`/api/sessions/${encodeURIComponent(id)}`, SessionDetail),
    createSession: (req: CreateSessionRequest) =>
      request("/api/sessions", SessionMeta, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
      }),
    dueReviews: () => request("/api/review/due", DueItem.array()),
    /** Starts a mixed review of the due skills; the server sends its first input. */
    startReview: () => request("/api/reviews", SessionMeta, { method: "POST" }),
    /** Deletes a course or review: its history, work dir and review schedule. */
    deleteSession: (id: string) =>
      request(`/api/sessions/${encodeURIComponent(id)}`, noContent, { method: "DELETE" }),
  };
}
export type Api = ReturnType<typeof createApi>;

/**
 * `idle`: never used · `connecting` · `open` · `offline`: dropped or unreachable, waiting
 * to retry · `closed`: shut down by `close()` for good.
 */
export type SocketStatus = "idle" | "connecting" | "open" | "offline" | "closed";

/** Why the socket gave up on an answer it could not deliver. */
export const OFFLINE_REASON = "could not reach the server";

/** The app's one WebSocket to `/api/ws`, shared by every view. */
export interface TutorSocket {
  /**
   * Sends now, or queues until the connection opens (connecting first if need be). If that
   * attempt fails, queued answers come back to subscribers as `rejected` with
   * `OFFLINE_REASON`, so nobody waits forever on an answer that never left.
   */
  send(message: ClientMessage): void;
  /** Withdraws the session's queued, not yet sent answer (or start); false if there was none. */
  unqueue(sessionId: string): boolean;
  /**
   * Receives every valid server message; `onReconnect` runs when the socket comes back after
   * a drop (messages may have been missed meanwhile). Returns an unsubscribe function.
   */
  subscribe(listener: (message: ServerMessage) => void, onReconnect?: () => void): () => void;
  status(): SocketStatus;
  /** Closes the connection for good; later sends are rejected. */
  close(): void;
}

export interface SocketOptions {
  WebSocketImpl?: typeof WebSocket;
  /** First reconnect delay; it doubles per failed attempt up to `maxDelayMs`. */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** Jitter source in [0, 1): each delay is 50–100% of the backoff (never below the min). */
  random?: () => number;
}

/**
 * Connects lazily on first subscribe or send, queues sends until open, and reconnects
 * after drops with exponential backoff and jitter.
 */
export function createSocket(url: string, opts: SocketOptions = {}): TutorSocket {
  const {
    WebSocketImpl = WebSocket,
    minDelayMs = 1_000,
    maxDelayMs = 15_000,
    random = Math.random,
  } = opts;
  const listeners = new Set<(m: ServerMessage) => void>();
  const reconnectListeners = new Set<() => void>();
  let queue: ClientMessage[] = [];
  let ws: WebSocket | null = null;
  let status: SocketStatus = "idle";
  let everOpened = false;
  /** Failed attempts since the connection was last open. */
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const deliver = (message: ServerMessage) => listeners.forEach((fn) => fn(message));

  const failQueued = (reason: string) => {
    const failed = queue;
    queue = [];
    for (const m of failed) {
      if (m.type !== "cancel") deliver({ type: "rejected", sessionId: m.sessionId, reason });
    }
  };

  const backoff = () => {
    const base = Math.min(maxDelayMs, minDelayMs * 2 ** failures++);
    return Math.max(minDelayMs, base * (0.5 + random() / 2));
  };

  const connect = () => {
    if (retry) clearTimeout(retry);
    retry = null;
    status = "connecting";
    const socket = new WebSocketImpl(url);
    ws = socket;
    socket.onopen = () => {
      status = "open";
      failures = 0;
      if (everOpened) reconnectListeners.forEach((fn) => fn());
      everOpened = true;
      for (const m of queue.splice(0)) socket.send(JSON.stringify(m));
    };
    socket.onmessage = (e: MessageEvent) => {
      let json: unknown;
      try {
        json = JSON.parse(String(e.data));
      } catch {
        return;
      }
      const parsed = ServerMessage.safeParse(json);
      if (parsed.success) deliver(parsed.data);
      else console.warn("socket: ignoring invalid server message", parsed.error.issues);
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      if (status === "closed") return;
      status = "offline";
      failQueued(OFFLINE_REASON);
      retry = setTimeout(connect, backoff());
    };
  };

  return {
    send(message) {
      if (status === "closed") {
        queue.push(message);
        return failQueued("the connection is closed");
      }
      if (ws && status === "open") return ws.send(JSON.stringify(message));
      queue.push(message);
      if (!ws) connect(); // idle, or waiting out a backoff: try now
    },
    unqueue(sessionId) {
      const before = queue.length;
      queue = queue.filter((m) => !(m.type !== "cancel" && m.sessionId === sessionId));
      return queue.length < before;
    },
    subscribe(listener, onReconnect) {
      if (status === "idle") connect();
      listeners.add(listener);
      if (onReconnect) reconnectListeners.add(onReconnect);
      return () => {
        listeners.delete(listener);
        if (onReconnect) reconnectListeners.delete(onReconnect);
      };
    },
    status: () => status,
    close() {
      status = "closed";
      if (retry) clearTimeout(retry);
      retry = null;
      const socket = ws;
      ws = null;
      socket?.close();
      failQueued("the connection is closed");
    },
  };
}

/** `ws(s)://<host>/api/ws` for the page's own origin. */
export function socketUrl(loc: Location = location): string {
  return `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}/api/ws`;
}
