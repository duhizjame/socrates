import type { TutorEvent } from "@socrates/protocol";

/**
 * Error events built from a CLI's own final `result` record (usage limit, quota, startup
 * failure), as opposed to errors the adapter adds when the process is cancelled, times out
 * or crashes. After such a result the CLI conversation may not exist, so the turn must not
 * count as having started it, even if the CLI printed text first. Tracked by identity, so
 * the mark never reaches events.jsonl or the wire.
 */
const resultErrors = new WeakSet<TutorEvent>();

export function cliResultError(message: string, detail?: string): TutorEvent {
  const event: TutorEvent = { type: "error", message, ...(detail && { detail }) };
  resultErrors.add(event);
  return event;
}

export const isCliResultError = (event: TutorEvent): boolean => resultErrors.has(event);
