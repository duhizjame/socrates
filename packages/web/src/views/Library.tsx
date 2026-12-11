import type { DueItem, Health, SessionSummary, Target } from "@socrates/protocol";
import { useEffect, useState } from "preact/hooks";
import { linkClick, navigate, sessionHref } from "../lib/router.js";
import { useServices } from "../lib/services.js";
import { masteryPercent } from "../lib/skills.js";
import { agoLabel, dueLabel } from "../lib/time.js";
import { useDueReviews } from "../lib/useDue.js";
import { useHealth } from "../lib/useHealth.js";
import { AppHeader } from "../parts/AppHeader.js";
import { StatusBadge } from "../parts/StatusBadge.js";
import "./library.css";

/** The first turn's input (spec §4 "New course"). */
export const openingRequest = (topic: string, target: Target, contextDir?: string) =>
  contextDir
    ? `Teach me ${topic}. Target level ${target}/5. Use the folder ${contextDir} as read-only context.`
    : `Teach me ${topic}. Target level ${target}/5.`;

const TARGETS: { value: Target; label: string }[] = [
  { value: 4, label: "4 · independent" },
  { value: 5, label: "5 · can teach it" },
];

function NewCourse() {
  const { api, socket } = useServices();
  const [topic, setTopic] = useState("");
  const [contextDir, setContextDir] = useState("");
  const [target, setTarget] = useState<Target>(4);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (e: Event) => {
    e.preventDefault();
    const t = topic.trim();
    const dir = contextDir.trim();
    if (!t || busy) return;
    setBusy(true);
    setError(null);
    try {
      const meta = await api.createSession({
        topic: t,
        target,
        ...(dir ? { contextDir: dir } : {}),
      });
      socket.send({
        type: "answer",
        sessionId: meta.id,
        text: openingRequest(t, target, meta.contextDir),
      });
      navigate(sessionHref(meta.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <form class="card new-course" onSubmit={start}>
      <h1>What do you want to master?</h1>
      <div class="new-course-row">
        <div class="field field-topic">
          <label for="topic">Topic</label>
          <input
            id="topic"
            value={topic}
            autoComplete="off"
            placeholder="e.g. Rust ownership, Bayesian priors, TCP congestion control"
            onInput={(e) => setTopic(e.currentTarget.value)}
          />
        </div>
        <fieldset class="field">
          <legend>Target</legend>
          <div class="segmented">
            {TARGETS.map((t) => (
              <label key={t.value} class={target === t.value ? "is-on" : ""}>
                <input
                  type="radio"
                  name="target"
                  class="sr-only"
                  checked={target === t.value}
                  onChange={() => setTarget(t.value)}
                />
                {t.label}
              </label>
            ))}
          </div>
        </fieldset>
        <button type="submit" class="btn-primary btn-start" disabled={!topic.trim() || busy}>
          Start diagnostic
        </button>
      </div>
      <div class="field field-context">
        <label for="context-dir">Context folder (optional)</label>
        <input
          id="context-dir"
          value={contextDir}
          autoComplete="off"
          placeholder="e.g. ~/projects/my-app — the tutor reads it but can never modify it; new notes go in its tutor-data/ folder"
          onInput={(e) => setContextDir(e.currentTarget.value)}
        />
      </div>
      <p class="hint">
        {error ? (
          <span class="form-error" role="alert">
            Could not create the course: {error}
          </span>
        ) : (
          "The tutor asks 3–5 placement questions before teaching anything."
        )}
      </p>
    </form>
  );
}

/** Deletes a session after the learner confirms; resolves to whether it was deleted. */
function useDelete(onDeleted: (id: string) => void) {
  const { api } = useServices();
  const [error, setError] = useState<string | null>(null);
  const remove = async (id: string, what: string) => {
    if (!confirm(`Delete ${what}? Its history and review schedule are removed for good.`)) return;
    setError(null);
    try {
      await api.deleteSession(id);
      onDeleted(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return { remove, error };
}

function CourseCard({
  course,
  onDelete,
}: {
  course: SessionSummary;
  onDelete: (id: string, what: string) => void;
}) {
  const { meta, map } = course;
  const pct = map ? masteryPercent(map) : 0;
  const mastered = meta.status === "mastered" || pct === 100;
  const detail = map
    ? `${map.skills.length} subskills · last studied ${agoLabel(meta.lastActiveAt)}`
    : `Diagnostic in progress · started ${agoLabel(meta.createdAt)}`;
  return (
    <li class="course-item">
      <button
        type="button"
        class="btn-delete"
        aria-label={`Delete course ${meta.topic}`}
        title="Delete course"
        onClick={() => onDelete(meta.id, `the course "${meta.topic}"`)}
      >
        ×
      </button>
      <a class="course-card" href={sessionHref(meta.id)} onClick={linkClick}>
        <div class="course-top">
          <span class="course-name">{meta.topic}</span>
          <span class="course-pct">{pct}%</span>
        </div>
        <div class="progress">
          <div
            class={mastered ? "progress-fill is-done" : "progress-fill"}
            style={{ width: `${pct}%` }}
          />
        </div>
        <span class="course-meta">
          {mastered ? "Mastered · " : ""}
          {detail} · target {meta.target}/5
        </span>
        {meta.contextDir && (
          <span class="course-context" title={meta.contextDir}>
            {meta.contextDir}
          </span>
        )}
      </a>
    </li>
  );
}

/** Mixed reviews not deleted yet, to pick up where they left off. */
function ActiveReviews({
  reviews,
  onDelete,
}: {
  reviews: SessionSummary[];
  onDelete: (id: string, what: string) => void;
}) {
  if (reviews.length === 0) return null;
  return (
    <ul class="review-list">
      {reviews.map(({ meta }) => (
        <li key={meta.id} class="review-item">
          <a class="btn btn-review" href={sessionHref(meta.id)} onClick={linkClick}>
            Resume mixed review
            <span class="review-when"> · started {agoLabel(meta.createdAt)}</span>
          </a>
          <button
            type="button"
            class="btn-delete"
            aria-label="Delete mixed review"
            title="Delete mixed review"
            onClick={() => onDelete(meta.id, "this mixed review")}
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Starts a mixed review of the due skills and opens it in Notebook view (spec §4). */
function RunReview({ due }: { due: DueItem[] | null }) {
  const { api } = useServices();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      navigate(sessionHref((await api.startReview()).id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div class="run-review">
      <button type="button" class="btn btn-review" disabled={!due?.length || busy} onClick={run}>
        Run a mixed review
      </button>
      {error && (
        <span class="form-error" role="alert">
          Could not start the review: {error}
        </span>
      )}
    </div>
  );
}

/** Why the harness is not ready, and what to do about it. */
function HealthBanner({ health }: { health: Health }) {
  const name = health.harness ?? "claude";
  const { reason, message } = health;
  // A missing binary needs installing, not a login; the server's own login message for
  // claude already explains the token fallback.
  const loginHint =
    name === "claude" &&
    (reason === "logged-out" || reason === undefined) &&
    !message?.includes("CLAUDE_CODE_OAUTH_TOKEN");
  return (
    <div class="banner" role="alert">
      The {name} CLI is not ready
      {message ? `: ${message.replace(/\.?$/, ".")}` : "."}
      {reason === "not-found" && (
        <>
          {" "}
          Install the {name} CLI (or put it on the <code>PATH</code> Socrates runs with), then
          restart Socrates.
        </>
      )}
      {loginHint && (
        <>
          {" "}
          Run <code>claude /login</code> on the host, or (in Docker on macOS) run{" "}
          <code>claude setup-token</code> and set <code>CLAUDE_CODE_OAUTH_TOKEN</code> (or{" "}
          <code>ANTHROPIC_API_KEY</code>) in <code>.env</code>, then restart Socrates.
        </>
      )}
    </div>
  );
}

/** Library (canvas Library board): new course, course cards, due reviews, health banner. */
export function Library() {
  const { api } = useServices();
  const health = useHealth();
  const [deletions, setDeletions] = useState(0);
  const due = useDueReviews(deletions);
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const { remove, error: deleteError } = useDelete((id) => {
    setSessions((list) => list?.filter((s) => s.meta.id !== id) ?? null);
    setDeletions((n) => n + 1);
  });

  useEffect(() => {
    api.listSessions().then(
      (list) =>
        setSessions(
          [...list].sort((a, b) => b.meta.lastActiveAt.localeCompare(a.meta.lastActiveAt)),
        ),
      (err: unknown) => setLoadError(String(err)),
    );
  }, [api]);
  const courses = sessions?.filter((s) => s.meta.kind === "course") ?? null;
  const reviews = sessions?.filter((s) => s.meta.kind === "review") ?? [];

  return (
    <div class="library">
      <AppHeader>
        <span class="spacer" />
        <StatusBadge health={health} />
        <span class="meta">{location.host} · sessions saved locally</span>
      </AppHeader>
      {health && !health.ok && <HealthBanner health={health} />}

      <div class="library-body">
        <NewCourse />

        <div class="library-columns">
          <section class="courses" aria-labelledby="courses-h">
            <h2 id="courses-h" class="section-label">
              Courses
            </h2>
            {loadError && <p class="empty">Could not load courses: {loadError}</p>}
            {deleteError && (
              <p class="form-error" role="alert">
                Could not delete: {deleteError}
              </p>
            )}
            {courses?.length === 0 && (
              <p class="empty">No courses yet. Pick a topic above to start one.</p>
            )}
            {courses && courses.length > 0 && (
              <ul class="course-grid">
                {courses.map((c) => (
                  <CourseCard key={c.meta.id} course={c} onDelete={remove} />
                ))}
              </ul>
            )}
          </section>

          <section class="due" aria-labelledby="due-h">
            <h2 id="due-h" class="section-label">
              Due for spaced review{due && due.length > 0 ? ` · ${due.length}` : ""}
            </h2>
            <div class="due-card">
              {due && due.length === 0 && (
                <p class="empty due-empty">
                  Nothing due. Skills join the queue once the tutor has tested you on them.
                </p>
              )}
              {due && due.length > 0 && (
                <ul class="due-list">
                  {due.map((d) => {
                    const when = dueLabel(d.dueAt);
                    return (
                      <li key={`${d.sessionId}:${d.skillId}`}>
                        <a class="due-item" href={sessionHref(d.sessionId)} onClick={linkClick}>
                          <span class="due-text">
                            <span class="due-skill">{d.skillName}</span>
                            <span class="due-course">
                              {d.topic} · level {d.level}
                            </span>
                          </span>
                          <span class={when.urgent ? "due-when is-urgent" : "due-when"}>
                            {when.text}
                          </span>
                        </a>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <ActiveReviews reviews={reviews} onDelete={remove} />
            <RunReview due={due} />
          </section>
        </div>
      </div>
    </div>
  );
}
