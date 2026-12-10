import type {
  ServerMessage,
  SessionDetail,
  SessionMeta,
  SkillMap,
  StoredEvent,
} from "@socrates/protocol";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "preact/hooks";
import { useServices } from "./services.js";

type ErrorEvent = Extract<StoredEvent, { type: "error" }>;

interface State {
  status: "loading" | "ready" | "missing" | "failed";
  loadError: string | null;
  meta: SessionMeta | null;
  map: SkillMap | null;
  events: StoredEvent[];
  /** Text of the assistant block being streamed (`text-delta`s since the last `text`). */
  liveText: string;
  /** A turn runs, or an answer was sent and the server has not confirmed or rejected it. */
  turnRunning: boolean;
  /** Why the server refused the last answer, if it did. */
  rejected: string | null;
  /** A GET is in flight; ws events meanwhile may or may not be in its result. */
  fetching: boolean;
  /** Events arrived during the fetch ... */
  stale: boolean;
  /** ... and one of them ended the turn. */
  endedWhileFetching: boolean;
  /** When to re-read the session to reconcile what the ws delivered during a fetch. */
  resync: "no" | "after-turn" | "now";
}

type Action =
  | { type: "fetch" }
  | { type: "loaded"; detail: SessionDetail }
  | { type: "load-failed"; missing: boolean; message: string }
  | { type: "message"; message: ServerMessage }
  | { type: "sent" };

const initial: State = {
  status: "loading",
  loadError: null,
  meta: null,
  map: null,
  events: [],
  liveText: "",
  turnRunning: false,
  rejected: null,
  fetching: true,
  stale: false,
  endedWhileFetching: false,
  resync: "no",
};

const BUSY_REASON = "a turn is already running";

function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "fetch":
      return { ...state, fetching: true, stale: false, endedWhileFetching: false, resync: "no" };
    case "loaded": {
      const { detail } = action;
      // Server events are persisted before they are broadcast, so once the turn has ended
      // the GET result is complete; while it runs, re-read after it ends.
      const resync =
        state.stale && detail.turnRunning
          ? state.endedWhileFetching
            ? "now"
            : "after-turn"
          : "no";
      return {
        ...state,
        status: "ready",
        loadError: null,
        meta: detail.meta,
        map: detail.map,
        events: detail.events,
        liveText: detail.turnRunning ? state.liveText : "",
        turnRunning: detail.turnRunning,
        fetching: false,
        stale: false,
        endedWhileFetching: false,
        resync,
      };
    }
    case "load-failed":
      return {
        ...state,
        status: action.missing ? "missing" : "failed",
        loadError: action.message,
        fetching: false,
      };
    case "sent":
      return { ...state, turnRunning: true, rejected: null };
    case "message":
      return onMessage(state, action.message);
  }
}

function onMessage(state: State, message: ServerMessage): State {
  if (message.type === "rejected") {
    return message.reason === BUSY_REASON
      ? { ...state, turnRunning: true }
      : { ...state, turnRunning: false, rejected: message.reason };
  }
  const { event } = message;
  const ends = event.type === "turn-end" || event.type === "error";
  if (state.fetching) {
    return { ...state, stale: true, endedWhileFetching: state.endedWhileFetching || ends };
  }
  if (event.type === "text-delta") return { ...state, liveText: state.liveText + event.text };

  const next: State = { ...state, events: [...state.events, event] };
  switch (event.type) {
    case "text":
      next.liveText = "";
      break;
    case "user-answer":
      next.turnRunning = true;
      next.rejected = null;
      break;
    case "skill-map":
      next.map = event.map;
      break;
    case "turn-end":
    case "error":
      next.turnRunning = false;
      next.liveText = "";
      if (state.resync === "after-turn") next.resync = "now";
      break;
  }
  return next;
}

/** The error that ended the latest turn, if it ended with one. */
export function lastTurnError(events: readonly StoredEvent[]): ErrorEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "user-answer") return null;
    if (e.type === "error") return e;
  }
  return null;
}

function lastAnswer(events: readonly StoredEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "user-answer") return e.text;
  }
  return null;
}

export interface SessionHandle {
  status: State["status"];
  loadError: string | null;
  meta: SessionMeta | null;
  map: SkillMap | null;
  events: StoredEvent[];
  liveText: string;
  turnRunning: boolean;
  rejected: string | null;
  /** The error that ended the latest turn (spec §5: offer Retry). */
  error: ErrorEvent | null;
  send(text: string): void;
  cancel(): void;
  /** Resends the latest answer. */
  retry(): void;
}

/**
 * One session: loads `GET /api/sessions/:id`, merges its live ws events, tracks whether a
 * turn runs and streams `text-delta`s into `liveText`.
 */
export function useSession(id: string): SessionHandle {
  const { api, socket } = useServices();
  const [state, dispatch] = useReducer(reduce, initial);
  const stateRef = useRef(state);
  stateRef.current = state;

  const load = useCallback(() => {
    dispatch({ type: "fetch" });
    api.getSession(id).then(
      (detail) => dispatch({ type: "loaded", detail }),
      (err: unknown) =>
        dispatch({
          type: "load-failed",
          missing: hasStatus404(err),
          message: err instanceof Error ? err.message : String(err),
        }),
    );
  }, [api, id]);

  useEffect(() => {
    const off = socket.subscribe((message) => {
      if (message.sessionId === id) dispatch({ type: "message", message });
    }, load);
    load();
    return off;
  }, [socket, id, load]);

  useEffect(() => {
    if (state.resync === "now") load();
  }, [state.resync, load]);

  const send = useCallback(
    (raw: string) => {
      const text = raw.trim();
      if (!text || stateRef.current.turnRunning) return;
      socket.send({ type: "answer", sessionId: id, text });
      dispatch({ type: "sent" });
    },
    [socket, id],
  );
  const cancel = useCallback(() => socket.send({ type: "cancel", sessionId: id }), [socket, id]);
  const retry = useCallback(() => {
    const text = lastAnswer(stateRef.current.events);
    if (text) send(text);
  }, [send]);

  const error = useMemo(() => lastTurnError(state.events), [state.events]);
  return {
    status: state.status,
    loadError: state.loadError,
    meta: state.meta,
    map: state.map,
    events: state.events,
    liveText: state.liveText,
    turnRunning: state.turnRunning,
    rejected: state.rejected,
    error,
    send,
    cancel,
    retry,
  };
}

function hasStatus404(err: unknown): boolean {
  return typeof err === "object" && err !== null && "status" in err && err.status === 404;
}
