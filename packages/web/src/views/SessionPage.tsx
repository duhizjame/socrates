import { useHealth } from "../lib/useHealth.js";
import { useDueSkillIds } from "../lib/useDue.js";
import { linkClick, sessionHref, type SessionView } from "../lib/router.js";
import { useSession } from "../lib/useSession.js";
import { AppHeader } from "../parts/AppHeader.js";
import { StatusBadge } from "../parts/StatusBadge.js";
import { ChatView } from "./ChatView.js";
import { NotebookView } from "./NotebookView.js";
import "./session.css";

/** A course or review session in Notebook (default) or Chat view; both share one hook. */
export function SessionPage({ id, view }: { id: string; view: SessionView }) {
  const session = useSession(id);
  const health = useHealth();
  // Re-read the review queue after each turn: a new map may change what is due.
  const turns = session.events.filter((e) => e.type === "turn-end").length;
  const dueSkillIds = useDueSkillIds(id, turns);

  if (session.status !== "ready" || !session.meta) {
    return (
      <>
        <AppHeader />
        <p class="page-message" role={session.status === "loading" ? "status" : "alert"}>
          {session.status === "loading" && "Loading session…"}
          {session.status === "missing" && "This session does not exist."}
          {session.status === "failed" && `Could not load the session: ${session.loadError}`}
          {session.status !== "loading" && (
            <>
              {" "}
              <a href="/" onClick={linkClick}>
                Back to the library
              </a>
            </>
          )}
        </p>
      </>
    );
  }

  const { meta } = session;
  const other: SessionView = view === "chat" ? "notebook" : "chat";
  return (
    <div class={`session session-${view}`}>
      <AppHeader>
        <span class="crumb-sep" aria-hidden="true">
          /
        </span>
        <span class="crumb">{meta.kind === "review" ? "Mixed review" : meta.topic}</span>
        <span class="pill">Target {meta.target}/5</span>
        <span class="spacer" />
        <StatusBadge health={health} />
        <span class="meta">{view === "notebook" ? "Notebook · " : ""}auto-saved</span>
        <a class="btn" href={sessionHref(id, other)} onClick={linkClick}>
          {other === "chat" ? "Chat view" : "Notebook view"}
        </a>
        <a class="btn" href="/" onClick={linkClick}>
          Library
        </a>
      </AppHeader>
      {view === "chat" ? (
        <ChatView session={session} dueSkillIds={dueSkillIds} />
      ) : (
        <NotebookView session={session} dueSkillIds={dueSkillIds} />
      )}
    </div>
  );
}
