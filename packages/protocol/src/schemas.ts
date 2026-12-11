import { z } from "zod";

/** Max UTF-8 size of a lesson's HTML (spec §3: html ≤ 200 KB). */
export const LESSON_HTML_MAX_BYTES = 200 * 1024;

const utf8 = new TextEncoder();

/**
 * True when `text` fits in `maxBytes` of UTF-8, counted exactly as `TextEncoder` encodes it
 * (an unpaired surrogate becomes U+FFFD, 3 bytes). Each UTF-16 code unit is 1–3 UTF-8 bytes,
 * so only strings between max/3 and max code units need encoding.
 */
export function fitsUtf8Bytes(text: string, maxBytes: number): boolean {
  if (text.length > maxBytes) return false;
  if (text.length * 3 <= maxBytes) return true;
  return utf8.encode(text).byteLength <= maxBytes;
}
const nonEmpty = z.string().trim().min(1);
const isoDate = z.iso.datetime();

export const SkillLevel = z.literal([0, 1, 2, 3, 4, 5]);
export type SkillLevel = z.infer<typeof SkillLevel>;

export const Skill = z.object({
  id: nonEmpty.describe("Stable id; reuse the same id for the same skill on every call"),
  name: nonEmpty,
  level: SkillLevel.describe("0 = not seen … 5 = mastered"),
  focus: z.boolean().optional().describe("True for the skill currently being taught"),
  note: z.string().optional(),
});
export type Skill = z.infer<typeof Skill>;

export const Target = z.literal([4, 5]);
export type Target = z.infer<typeof Target>;

export const SkillMap = z.object({
  topic: nonEmpty,
  target: Target,
  skills: z
    .array(Skill)
    .min(1)
    .refine((skills) => new Set(skills.map((s) => s.id)).size === skills.length, {
      message: "skill ids must be unique",
    }),
  misconceptions: z.array(z.string()).optional(),
});
export type SkillMap = z.infer<typeof SkillMap>;

export const Lesson = z.object({
  title: nonEmpty,
  html: z
    .string()
    .min(1)
    .refine((html) => fitsUtf8Bytes(html, LESSON_HTML_MAX_BYTES), {
      message: `html must be at most ${LESSON_HTML_MAX_BYTES} bytes`,
    })
    .describe("Self-contained HTML document or fragment; no external resources"),
});
export type Lesson = z.infer<typeof Lesson>;

export const QuestionKind = z.enum([
  "open",
  "predict",
  "explain",
  "find-flaw",
  "apply",
  "exercise",
]);
export type QuestionKind = z.infer<typeof QuestionKind>;

export const Question = z.object({
  id: nonEmpty,
  kind: QuestionKind,
  prompt: nonEmpty.describe("The full question as the learner should read it (markdown)"),
});
export type Question = z.infer<typeof Question>;

const textDelta = z.object({ type: z.literal("text-delta"), text: z.string() });
const storedEventTypes = [
  z.object({
    type: z.literal("user-answer"),
    text: z.string(),
    at: isoDate,
    /**
     * Sent by the server, not typed by the learner (a course's or review's opening prompt):
     * views hide it. Absent on learner answers and on events stored before it existed.
     */
    synthetic: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("skill-map"), map: SkillMap }),
  z.object({ type: z.literal("lesson"), lesson: Lesson }),
  z.object({ type: z.literal("question"), question: Question }),
  z.object({ type: z.literal("tool-activity"), tool: z.string(), summary: z.string() }),
  z.object({
    type: z.literal("turn-end"),
    costUsd: z.number().optional(),
    durationMs: z.number().optional(),
  }),
  z.object({ type: z.literal("error"), message: z.string(), detail: z.string().optional() }),
] as const;

export const TutorEvent = z.discriminatedUnion("type", [textDelta, ...storedEventTypes]);
export type TutorEvent = z.infer<typeof TutorEvent>;
/** Events persisted to events.jsonl: everything except live-only text deltas. */
export const StoredEvent = z.discriminatedUnion("type", storedEventTypes);
export type StoredEvent = z.infer<typeof StoredEvent>;

// ---- ws ----

export const ClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("answer"), sessionId: nonEmpty, text: nonEmpty }),
  z.object({ type: z.literal("cancel"), sessionId: nonEmpty }),
  /** Runs (or re-runs, after it failed) the session's opening turn, before any answer. */
  z.object({ type: z.literal("start"), sessionId: nonEmpty }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

/** A session event's position: its 0-based index among the session's stored events. */
export const Seq = z.number().int().nonnegative();

export const ServerMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("event"),
    sessionId: nonEmpty,
    /**
     * Stored events: their index in the session's history (`SessionDetail.events`).
     * `text-delta`: the seq the next stored event will get, i.e. the event (normally the
     * `text`) that completes the streamed block, unless the turn ends first.
     */
    seq: Seq,
    event: TutorEvent,
  }),
  z.object({
    type: z.literal("rejected"),
    /** Absent when the refused message named no valid session. */
    sessionId: nonEmpty.optional(),
    reason: z.string(),
  }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

// ---- store / API ----

export const SessionMeta = z.object({
  id: nonEmpty,
  topic: nonEmpty,
  target: Target,
  kind: z.enum(["course", "review"]),
  contextDir: nonEmpty.optional(),
  createdAt: isoDate,
  lastActiveAt: isoDate,
  status: z.enum(["active", "mastered"]),
  /**
   * The CLI conversation exists, so later turns resume it. Absent in sessions stored before
   * it was added; the server then infers it from the history.
   */
  cliStarted: z.boolean().optional(),
});
export type SessionMeta = z.infer<typeof SessionMeta>;

export const CreateSessionRequest = z.object({
  topic: nonEmpty,
  target: Target,
  contextDir: nonEmpty.optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequest>;

export const ReviewEntry = z.object({
  level: SkillLevel,
  lastTestedAt: isoDate,
  dueAt: isoDate,
});
export type ReviewEntry = z.infer<typeof ReviewEntry>;

/** `{ [sessionId]: { [skillId]: ReviewEntry } }` */
export const ReviewState = z.record(z.string(), z.record(z.string(), ReviewEntry));
export type ReviewState = z.infer<typeof ReviewState>;

export const DueItem = z.object({
  ...ReviewEntry.pick({ level: true, dueAt: true }).shape,
  sessionId: z.string(),
  topic: z.string(),
  skillId: z.string(),
  skillName: z.string(),
});
export type DueItem = z.infer<typeof DueItem>;

export const SessionSummary = z.object({
  meta: SessionMeta,
  map: SkillMap.nullable(),
});
export type SessionSummary = z.infer<typeof SessionSummary>;

export const SessionDetail = z.object({
  ...SessionSummary.shape,
  events: z.array(StoredEvent),
  /** Seq of the next stored event (= `events.length`); live events from it on are new. */
  nextSeq: Seq,
  /** Whether a turn was running when `events` was read (one consistent snapshot). */
  turnRunning: z.boolean(),
});
export type SessionDetail = z.infer<typeof SessionDetail>;

export const Health = z.object({
  ok: z.boolean(),
  harness: z.string().optional(),
  version: z.string().optional(),
  message: z.string().optional(),
  /** Why the harness is not ready: its CLI binary is missing, logged out, or failed. */
  reason: z.enum(["not-found", "logged-out", "failed"]).optional(),
});
export type Health = z.infer<typeof Health>;

// ---- UI tools (ui-mcp registers them; the stream parser re-validates their input) ----

/** Name of the MCP server in ui-mcp.json; the CLI prefixes tool names with `mcp__<server>__`. */
export const UI_MCP_SERVER_NAME = "ui";
export const UI_TOOL_PREFIX = `mcp__${UI_MCP_SERVER_NAME}__`;

export const UI_TOOLS = {
  update_skill_map: SkillMap,
  show_lesson: Lesson,
  ask_question: Question,
} as const;
export type UiToolName = keyof typeof UI_TOOLS;
export type UiToolInput<K extends UiToolName> = z.infer<(typeof UI_TOOLS)[K]>;

// ---- tutor files (ui-mcp's create-only artifact tool; the tutor has no Write/Edit/Bash) ----

/** Create-only ui-mcp tool: saves a new file under `<contextDir ?? workDir>/tutor-data/`. */
export const TUTOR_FILE_TOOL = "create_tutor_file";
/** Folder, inside the context dir (or the work dir), that holds tutor-created files. */
export const TUTOR_DIR_NAME = "tutor-data";
/** Max UTF-8 size of one tutor-created file. */
export const TUTOR_FILE_MAX_BYTES = 1024 * 1024;

export const TutorFile = z.object({
  path: nonEmpty.describe(`Path relative to ./${TUTOR_DIR_NAME}/, e.g. "notes/summary.md"`),
  content: z
    .string()
    .refine((content) => fitsUtf8Bytes(content, TUTOR_FILE_MAX_BYTES), {
      message: `content must be at most ${TUTOR_FILE_MAX_BYTES} bytes`,
    })
    .describe("Full text content of the new file"),
});
export type TutorFile = z.infer<typeof TutorFile>;
