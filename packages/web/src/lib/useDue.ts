import type { DueItem } from "@socrates/protocol";
import { useEffect, useMemo, useState } from "preact/hooks";
import { useServices } from "./services.js";

/** The spaced-review queue, re-read whenever `refreshKey` changes. */
export function useDueReviews(refreshKey: unknown = 0): DueItem[] | null {
  const { api } = useServices();
  const [due, setDue] = useState<DueItem[] | null>(null);
  useEffect(() => {
    let live = true;
    api.dueReviews().then(
      (items) => live && setDue(items),
      () => live && setDue([]),
    );
    return () => {
      live = false;
    };
  }, [api, refreshKey]);
  return due;
}

/** Ids of this session's skills that are due for review. */
export function useDueSkillIds(sessionId: string, refreshKey: unknown): ReadonlySet<string> {
  const due = useDueReviews(refreshKey);
  return useMemo(
    () => new Set((due ?? []).filter((d) => d.sessionId === sessionId).map((d) => d.skillId)),
    [due, sessionId],
  );
}
