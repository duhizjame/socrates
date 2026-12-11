import type {
  ServerMessage,
  SessionDetail,
  SessionMeta,
  SkillMap,
  StoredEvent,
} from "@socrates/protocol";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "preact/hooks";
import { isSyntheticAnswer } from "./cells.js";
import { useServices } from "./services.js";

type ErrorEvent = Extract<StoredEvent, { type: "error" }>;
type EventMessage = Extract<ServerMessage, { type: "event" }>;

interface State {
  status: "loading" | "ready" | "missing" | "failed";
  loadError: string | null;
  meta: SessionMeta | null;
  map: SkillMap | null;
  /** The stored history; an event's index is its seq. */
  events: StoredEvent[];
  /** Text of the assistant block being streamed (`text-delta`s since the last `text`). */
  liveText: string;
  /** Seq of the first delta in `liveText` (-1 when empty). */
  liveSeq: number;
  /** A turn runs, or an answer was sent and the server has not confirmed or rejected it. */
  turnRunning: boolean;
  /** An answer was sent and the server has not yet stored or rejected it. */
  answerPending: boolean;
  /** Why the server refused the last answer, if it did. */
  rejected: string | null;
  /** The answer awaiting the server's confirmation (null for a `start`). */
  pendingText: string | null;
  /** History length when it was sent: a stored copy of it can only come after. */
  pendingFrom: number;
  /** An answer the server never took (rejected, withdrawn or lost), for the composer. */
  draft: Draft | null;
  /** A GET is in flight: live events are buffered, then replayed against its snapshot. */
  fetching: boolean;
  buffer: EventMessage[];
  /** A live event showed that some were missed (e.g. while offline): re-read the session. */
  resync: boolean;
}

type Action =
  | { type: "fetch"; reconnected?: boolean }
  | { type: "loaded"; detail: SessionDetail }
  | { type: "load-failed"; missing: boolean; message: string }
  | { type: "message"; message: ServerMessage }
  | { type: "sent"; text: string | null }
  /**
   * The user gave up on the pending answer: `withdrawn` when it provably never left
   * (unqueued), else it may yet reach the server and the next load tells.
   */
  | { type: "unlock"; withdrawn: boolean };

/** Text handed back to the composer; a new object each time, so it can tell repeats. */
export interface Draft {
  text: string;
}

const initial: State = {
  status: "loading",
  loadError: null,
  meta: null,
  map: null,
  events: [],
  liveText: "",
  liveSeq: -1,
  turnRunning: false,
  answerPending: false,
  rejected: null,
  pendingText: null,
  pendingFrom: 0,
  draft: null,
  fetching: true,
  buffer: [],
  resync: false,
};

const BUSY_REASON = "a turn is already running";

const endsTurn = (e: { type: string }) => e.type === "turn-end" || e.type === "error";
/** Events after which streamed text is complete: the block's `text`, or the turn's end. */
const endsLiveText = (e: StoredEvent) => e.type === "text" || endsTurn(e);

/** Index of the latest event that completed a streamed block, or -1. */
function lastLiveTextEnd(events: readonly StoredEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) if (endsLiveText(events[i]!)) return i;
  return -1;
}

function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "fetch":
      // Keep the buffer: whichever GET lands last replays it against its own snapshot. After
      // a drop, an answer sent on the dead socket either reached the server (the snapshot
      // shows it) or was lost: either way stop waiting for its confirmation.
      return {
        ...state,
        fetching: true,
        resync: false,
        answerPending: action.reconnected ? false : state.answerPending,
      };
    case "loaded":
      return onLoaded(state, action.detail);
    case "load-failed":
      return {
        ...state,
        status: action.missing ? "missing" : "failed",
        loadError: action.message,
        fetching: false,
        buffer: [],
      };
    case "sent":
      return {
        ...state,
        turnRunning: true,
        answerPending: true,
        rejected: null,
        pendingText: action.text,
        pendingFrom: state.events.length,
        draft: null,
      };
    case "unlock": {
      const next = {
        ...state,
        turnRunning: false,
        answerPending: false,
        liveText: "",
        liveSeq: -1,
      };
      return action.withdrawn ? returnDraft(next) : next;
    }
    case "message":
      return onMessage(state, action.message);
  }
}

/** Hands the pending answer back to the composer: the server never took it. */
function returnDraft(state: State): State {
  const { pendingText } = state;
  return {
    ...state,
    pendingText: null,
    draft: pendingText === null ? state.draft : { text: pendingText },
  };
}

/**
 * An answer no longer awaited (the socket dropped, or the user gave up) that the snapshot
 * does not hold was lost on the way: hand it back. One the snapshot holds was taken.
 */
function settlePending(state: State, events: readonly StoredEvent[]): State {
  if (state.pendingText === null || state.answerPending) return state;
  const stored = events
    .slice(state.pendingFrom)
    .some((e) => e.type === "user-answer" && e.text === state.pendingText);
  return stored ? { ...state, pendingText: null } : returnDraft(state);
}

/**
 * Takes the snapshot, keeps the streamed text only if the snapshot has not completed it,
 * then replays the events buffered during the GET: those the snapshot holds (seq below
 * `nextSeq`) are skipped, the rest applied, so nothing is lost or shown twice.
 */
function onLoaded(state: State, detail: SessionDetail): State {
  const keepLive =
    detail.turnRunning && state.liveText !== "" && state.liveSeq > lastLiveTextEnd(detail.events);
  const base: State = {
    ...state,
    status: "ready",
    loadError: null,
    meta: detail.meta,
    map: detail.map,
    events: detail.events,
    liveText: keepLive ? state.liveText : "",
    liveSeq: keepLive ? state.liveSeq : -1,
    turnRunning: detail.turnRunning || state.answerPending,
    fetching: false,
    buffer: [],
    resync: false,
  };
  return state.buffer.reduce(applyEvent, settlePending(base, detail.events));
}

function onMessage(state: State, message: ServerMessage): State {
  if (message.type === "rejected") {
    const next = returnDraft({ ...state, answerPending: false });
    return message.reason === BUSY_REASON
      ? { ...next, turnRunning: true }
      : { ...next, turnRunning: false, rejected: message.reason };
  }
  if (state.fetching) return { ...state, buffer: [...state.buffer, message] };
  return applyEvent(state, message);
}

/** Applies one live event by its seq: known ones are skipped, a gap asks for a reload. */
function applyEvent(state: State, { seq, event }: EventMessage): State {
  const known = state.events.length;
  if (seq > known) return { ...state, resync: true };
  if (event.type === "text-delta") {
    // A delta whose block the history already completed is stale.
    if (seq <= lastLiveTextEnd(state.events)) return state;
    return {
      ...state,
      liveText: state.liveText + event.text,
      liveSeq: state.liveText ? state.liveSeq : seq,
    };
  }
  if (seq < known) {
    // Already in the history (a GET got it first), but still news: a stored answer
    // confirms ours, and ending events are broadcast only once the server has freed the
    // turn, so a late one still unlocks the composer unless a newer turn has begun.
    if (event.type === "user-answer") return { ...state, answerPending: false, pendingText: null };
    const newerTurn = state.events.slice(seq + 1).some((e) => e.type === "user-answer");
    if (endsTurn(event) && state.turnRunning && !state.answerPending && !newerTurn) {
      return { ...state, turnRunning: false, liveText: "", liveSeq: -1 };
    }
    return state;
  }

  const next: State = { ...state, events: [...state.events, event] };
  switch (event.type) {
    case "text":
      next.liveText = "";
      next.liveSeq = -1;
      break;
    case "user-answer":
      next.turnRunning = true;
      next.answerPending = false;
      next.pendingText = null;
      next.rejected = null;
      break;
    case "skill-map":
      next.map = event.map;
      break;
    case "turn-end":
    case "error":
      next.turnRunning = next.answerPending;
      next.liveText = "";
      next.liveSeq = -1;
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

/**
 * The latest answer to resend, or null before the learner's first (only synthetic prompts).
 * A legacy opening prompt, stored before `synthetic` existed, is resent as it always was.
 */
function lastAnswer(events: readonly StoredEvent[]): string | null {
  const e = events.findLast((e) => e.type === "user-answer" && !e.synthetic);
  return e?.type === "user-answer" ? e.text : null;
}

/** The learner's own latest answer (never a hidden opening prompt), or null. */
function lastLearnerAnswer(events: readonly StoredEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "user-answer" && !isSyntheticAnswer(e, i)) return e.text;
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
  /** An answer the server never took, to put back in the composer. */
  draft: Draft | null;
  /** The latest answer the learner gave, for "Edit & retry" after a failed turn. */
  retryText: string | null;
  /** The error that ended the latest turn (spec §5: offer Retry). */
  error: ErrorEvent | null;
  send(text: string): void;
  cancel(): void;
  /** Resends the latest answer; before the learner's first, re-runs the opening turn. */
  retry(): void;
}

/**
 * One session: loads `GET /api/sessions/:id`, merges its live ws events by seq (buffering
 * those that arrive during a load), tracks whether a turn runs and streams `text-delta`s
 * into `liveText`.
 */
export function useSession(id: string): SessionHandle {
  const { api, socket } = useServices();
  const [state, dispatch] = useReducer(reduce, initial);
  const stateRef = useRef(state);
  stateRef.current = state;

  // Only the latest GET counts: an older one resolving late would roll the history back.
  const latestLoad = useRef(0);
  const load = useCallback(
    (reconnected = false) => {
      const request = ++latestLoad.current;
      const current = () => request === latestLoad.current;
      dispatch({ type: "fetch", reconnected });
      api.getSession(id).then(
        (detail) => current() && dispatch({ type: "loaded", detail }),
        (err: unknown) =>
          current() &&
          dispatch({
            type: "load-failed",
            missing: hasStatus404(err),
            message: err instanceof Error ? err.message : String(err),
          }),
      );
    },
    [api, id],
  );

  useEffect(() => {
    const off = socket.subscribe(
      (message) => {
        if (message.sessionId === id) dispatch({ type: "message", message });
      },
      () => load(true),
    );
    load();
    return off;
  }, [socket, id, load]);

  useEffect(() => {
    if (state.resync) load();
  }, [state.resync, load]);

  const send = useCallback(
    (raw: string) => {
      const text = raw.trim();
      if (!text || stateRef.current.turnRunning) return;
      socket.send({ type: "answer", sessionId: id, text });
      dispatch({ type: "sent", text });
    },
    [socket, id],
  );
  // An answer still queued offline is simply withdrawn. Offline, nothing can confirm the
  // cancel, so unlock at once (the reload after reconnecting re-syncs `turnRunning`); the
  // cancel itself still goes out once connected, in case the server is running the turn.
  const cancel = useCallback(() => {
    if (socket.unqueue(id)) return dispatch({ type: "unlock", withdrawn: true });
    if (socket.status() !== "open") dispatch({ type: "unlock", withdrawn: false });
    socket.send({ type: "cancel", sessionId: id });
  }, [socket, id]);
  const retry = useCallback(() => {
    const text = lastAnswer(stateRef.current.events);
    if (text) return send(text);
    if (stateRef.current.turnRunning) return;
    socket.send({ type: "start", sessionId: id });
    dispatch({ type: "sent", text: null });
  }, [send, socket, id]);

  const error = useMemo(() => lastTurnError(state.events), [state.events]);
  const retryText = useMemo(() => lastLearnerAnswer(state.events), [state.events]);
  return {
    status: state.status,
    loadError: state.loadError,
    meta: state.meta,
    map: state.map,
    events: state.events,
    liveText: state.liveText,
    turnRunning: state.turnRunning,
    rejected: state.rejected,
    draft: state.draft,
    retryText,
    error,
    send,
    cancel,
    retry,
  };
}

function hasStatus404(err: unknown): boolean {
  return typeof err === "object" && err !== null && "status" in err && err.status === 404;
}
