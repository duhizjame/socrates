import type { Question, StoredEvent } from "@socrates/protocol";

/** An event with its index in the session's history: a key that regrouping never moves. */
export type WithSeq<T> = T & { seq: number };

/** Tutor output shown in a cell around its prompt. */
export type CellItem = WithSeq<
  Extract<StoredEvent, { type: "text" | "lesson" | "skill-map" | "tool-activity" | "error" }>
>;

export type CellPrompt = { kind: "question"; question: Question } | { kind: "text"; text: string };

export interface Cell {
  /** Stable across appended events (index of the cell's first event). */
  key: string;
  /** 1-based number among question cells; null for other cells. */
  number: number | null;
  /** Lessons, text and activity leading up to the prompt. */
  lead: CellItem[];
  /** The question, or (when a turn ended without one) the tutor's last text. */
  prompt: CellPrompt | null;
  /** Tutor output after the prompt in the same turn. */
  after: CellItem[];
  answer: { text: string; at: string } | null;
}

export interface Notebook {
  cells: Cell[];
  /** The unanswered last cell the learner answers now ("Your turn"), if any. */
  active: Cell | null;
}

/** Opening prompts the server or Library sent before `synthetic` was stored. */
const LEGACY_OPENING = [/^Teach me .* Target level [45]\/5\./s, /^Review drill: /];

/**
 * Whether `events[index]` is a prompt the server sent for the learner (a course's or a
 * review's opening), which views hide: marked `synthetic`, or, in histories stored before
 * that flag, a first event worded like one.
 */
export function isSyntheticAnswer(event: StoredEvent, index: number): boolean {
  if (event.type !== "user-answer") return false;
  return (
    event.synthetic === true || (index === 0 && LEGACY_OPENING.some((re) => re.test(event.text)))
  );
}

/**
 * Groups a session's events into Notebook cells (spec §3): a cell starts at each
 * `question` and holds the lessons and text before it, the question, then the
 * `user-answer`. A turn that ends without a question falls back to its last `text` as
 * the prompt, so there is still something to answer.
 */
export function groupCells(
  events: readonly StoredEvent[],
  opts: { turnRunning?: boolean } = {},
): Notebook {
  const cells: Cell[] = [];
  let cur: Cell | null = null;
  let questions = 0;

  const open = (index: number): Cell => (cur ??= blank(index));
  const close = () => {
    if (cur) cells.push(cur);
    cur = null;
  };

  events.forEach((event, index) => {
    switch (event.type) {
      case "turn-end":
        return;
      case "question": {
        const c = open(index);
        if (c.prompt?.kind === "question" && c.prompt.question.id === event.question.id) {
          c.prompt = { kind: "question", question: event.question };
          return;
        }
        if (c.prompt) {
          close();
          return startQuestion(open(index), event.question);
        }
        return startQuestion(c, event.question);
      }
      case "user-answer": {
        // A hidden prompt ends what came before it (a failed opening) without an answer.
        if (isSyntheticAnswer(event, index)) return close();
        const c = open(index);
        if (!c.prompt) promoteLastText(c);
        c.answer = { text: event.text, at: event.at };
        close();
        return;
      }
      default: {
        const c = open(index);
        (c.prompt ? c.after : c.lead).push({ ...event, seq: index });
      }
    }
  });

  function startQuestion(c: Cell, question: Question) {
    c.prompt = { kind: "question", question };
    c.number = ++questions;
  }

  const last = cur as Cell | null;
  if (last) {
    if (!last.prompt && !opts.turnRunning) promoteLastText(last);
    cells.push(last);
  }
  const active = last && last.prompt && !opts.turnRunning ? last : null;
  return { cells, active };
}

function blank(index: number): Cell {
  return { key: `cell-${index}`, number: null, lead: [], prompt: null, after: [], answer: null };
}

/** Makes the cell's last `text` its prompt; what followed it moves after the prompt. */
function promoteLastText(cell: Cell) {
  const i = cell.lead.findLastIndex((item) => item.type === "text");
  if (i < 0) return;
  const item = cell.lead[i] as Extract<CellItem, { type: "text" }>;
  cell.prompt = { kind: "text", text: item.text };
  cell.after = cell.lead.slice(i + 1);
  cell.lead = cell.lead.slice(0, i);
}
