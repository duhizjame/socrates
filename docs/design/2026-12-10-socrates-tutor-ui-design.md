# Socrates — a local web UI for the socratic-tutor skill

- **Date:** 2026-12-10
- **Status:** Approved design
- **Visual design:** https://claude.ai/artifact/Q8h5STWCKuGbb5YEa24QZc (A · Chat, B · Notebook, Library, Architecture)

## 1. Goal

Give the `socratic-tutor` Claude Code skill a nicer learning surface than a terminal:

- a **live skill map** instead of the ASCII map,
- **rich HTML lessons** the tutor renders (tables, diagrams, small demos),
- **auto-saved sessions** that resume without the manual "save state" block, and a
  **spaced-review queue** across courses.

It runs locally in one Docker container, for a single user, and drives the existing
`claude` CLI and its login. The tutoring behaviour stays in the skill; this project adds
no teaching logic of its own.

### Success criteria

1. From the Library, starting a topic runs the skill's diagnostic and shows the skill map
   in the UI within the first tutor turn that places the user.
2. Every tutor question becomes an answerable cell (Notebook) or message (Chat); the
   composer is enabled only between turns.
3. Closing the browser or restarting the container and reopening a course shows the full
   history and continues the same CLI conversation.
4. Skill-level changes update the review queue; "Run a mixed review" drills due skills
   and writes levels back to their courses.
5. Lesson HTML cannot reach the network, the parent page or other origins.

### Non-goals (v1)

Other harnesses (Antigravity, Codex — only the adapter interface is built), multi-user or
auth, PDF export of notebooks, structured answer widgets (code editor, multiple choice).

## 2. Decisions

| Decision | Choice | Why |
|---|---|---|
| Server stack | Node 26 + TypeScript, Fastify + `ws` | One language end to end; shared types |
| Frontend | Preact + Vite, built to static files served by the server | Small, component model, no SSR needed |
| Structured output | A local stdio **MCP server with UI tools** | Schema-validated JSON arrives as `tool_use` events; no markdown parsing |
| CLI process model | **One `claude -p` process per turn** with `--session-id` / `--resume` | Stateless, simple crash recovery; a long-lived `--input-format stream-json` process can replace it behind the adapter later |
| Tutor tools | `Bash Read Write Edit WebSearch WebFetch mcp__ui__*` | Skill wants to check real output; research needs the web; container is the sandbox |
| Network | Container and CLI: full outbound internet (Claude API, web research, package installs). **Lesson iframe only:** no network | Model-written HTML runs in the user's browser |
| Storage | Plain JSON / JSONL files under `/data` | Single user; readable; trivial backup |
| Layouts | Notebook primary, Chat secondary, same event stream | Per the visual design |

## 3. Architecture

```
browser (Preact) ──HTTP + WebSocket── server (Node, in Docker) ──spawn per turn── claude -p
                                         │                                         │
                                         └── /data (JSON files)          ui-mcp (stdio MCP)
```

### Repository layout (pnpm workspace)

```
socrates/
├─ packages/
│  ├─ protocol/   TS types + zod schemas shared by all packages
│  ├─ ui-mcp/     stdio MCP server exposing the UI tools
│  ├─ server/
│  │   ├─ harness/  HarnessAdapter interface, ClaudeCliAdapter, FakeHarness
│  │   ├─ stream/   stream-json line parser → TutorEvent
│  │   ├─ store/    session + review files in /data
│  │   ├─ review/   spaced-review scheduler (pure)
│  │   └─ http/     REST + WebSocket routes, static hosting
│  └─ web/
│      ├─ views/    Library, Notebook, Chat
│      └─ parts/    SkillMap, LessonFrame, Composer, CommandChips
├─ prompt/ui-protocol.md     appended system prompt
├─ fixtures/                 recorded stream-json turns
├─ Dockerfile
└─ compose.yaml
```

### Units

**protocol** — the only place cross-boundary shapes are defined.

```ts
type SkillLevel = 0 | 1 | 2 | 3 | 4 | 5;
interface Skill { id: string; name: string; level: SkillLevel; focus?: boolean; note?: string }
interface SkillMap { topic: string; target: 4 | 5; skills: Skill[]; misconceptions?: string[] }
interface Lesson { title: string; html: string }
interface Question { id: string; kind: "open" | "predict" | "explain" | "find-flaw" | "apply" | "exercise"; prompt: string }

type TutorEvent =
  | { type: "user-answer"; text: string; at: string }
  | { type: "text-delta"; text: string }          // live only, never stored
  | { type: "text"; text: string }                 // completed assistant text block
  | { type: "skill-map"; map: SkillMap }
  | { type: "lesson"; lesson: Lesson }
  | { type: "question"; question: Question }
  | { type: "tool-activity"; tool: string; summary: string }
  | { type: "turn-end"; costUsd?: number; durationMs?: number }
  | { type: "error"; message: string; detail?: string };
```

**ui-mcp** — stdio MCP server, no state. Tools:

| Tool | Input | Returns |
|---|---|---|
| `update_skill_map` | `SkillMap` | `"ok"` or the zod error text |
| `show_lesson` | `Lesson` (html ≤ 200 KB) | `"ok"` or error |
| `ask_question` | `Question` | `"ok — now end your message and wait"` or error |

A validation error is returned as the tool result so the model can correct itself in
the same turn.

**HarnessAdapter** (server/harness)

```ts
interface HarnessAdapter {
  runTurn(opts: { sessionId: string; cwd: string; input: string; isFirst: boolean; signal: AbortSignal }): AsyncIterable<TutorEvent>;
  health(): Promise<{ ok: boolean; version?: string; message?: string }>;
}
```

`ClaudeCliAdapter` spawns:

```
claude -p <input>
  (--session-id <id> | --resume <id>)
  --output-format stream-json --verbose --include-partial-messages
  --mcp-config <path to ui-mcp.json> --strict-mcp-config
  --append-system-prompt-file prompt/ui-protocol.md
  --tools Bash,Read,Write,Edit,WebSearch,WebFetch,Skill
  --settings '{"disableAllHooks":true}'
  --allowedTools "Bash Read Write Edit WebSearch WebFetch Skill mcp__ui__*"
  --permission-mode acceptEdits
```

`--tools` keeps only the tutor's built-ins (plus `Skill` to load socratic-tutor); with
the short tool list the UI tools load directly instead of behind `ToolSearch`.
`--strict-mcp-config` ignores the user's other MCP servers. User-level settings must
stay loaded (they carry the user's skills), so hooks are turned off with
`--settings` instead of `--setting-sources`. `ui-mcp.json` is generated at startup
(absolute paths; the CLI's cwd is the session work dir).

with `cwd = /data/work/<id>`. `FakeHarness` replays a fixture file and is used by all
server and UI tests.

**stream parser** — pure `(line: string) => TutorEvent[]`:

- `stream_event` text deltas → `text-delta`
- completed assistant text content blocks → `text`
- `tool_use` named `mcp__ui__update_skill_map | show_lesson | ask_question` → re-validated
  with zod → `skill-map | lesson | question` (invalid input → dropped, logged)
- any other `tool_use` → `tool-activity` (e.g. `Bash: duckdb -c "…"`)
- `result` message → `turn-end` with cost and duration
- unparseable line → ignored, logged

**store** — files under `/data`:

```
/data/sessions/<id>/meta.json      { id, topic, target, kind: "course"|"review", createdAt, lastActiveAt, status: "active"|"mastered" }
/data/sessions/<id>/events.jsonl   every TutorEvent except text-delta, in order
/data/sessions/<id>/map.json       latest SkillMap
/data/review.json                  { [sessionId]: { [skillId]: { level, lastTestedAt, dueAt } } }
/data/work/<id>/                   tutor's working directory
```

Writes are append-only for `events.jsonl`; `map.json` and `review.json` are written via
temp file + rename.

**review** — pure scheduler. When a `skill-map` event arrives, for each skill whose level
rose or held while it was the focus or under review: `lastTestedAt = now`,
`dueAt = now + INTERVAL_DAYS[level]` with `INTERVAL_DAYS = [1, 1, 2, 4, 8, 16]`. A level
drop resets `dueAt = now + 1 day`. The due queue is all skills with `dueAt <= now + 1 day`,
sorted by `dueAt`, except level-0 skills (never taught, so nothing to review). A mixed review
passes the ids it drilled, so held levels there also count as tested.

**web**

- **Library** — new course (topic + target 4/5), course cards from `meta.json` + `map.json`,
  due-review list, "Run a mixed review".
- **Notebook** — groups events into cells. A cell starts at each `question` and holds the
  lessons and text before it, the `question`, then the `user-answer`. The last
  unanswered `question` is the active "Your turn" cell. The chapter rail is the skill map.
- **Chat** — the same events as a flat message list, with the skill map in a side panel.
- **SkillMap** — five-segment level bars (one per level 1–5), focus and review-due markers, misconceptions.
- **LessonFrame** — `<iframe sandbox="allow-scripts" srcdoc=…>`; srcdoc is prefixed with a
  CSP `<meta>`: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:`.
  A small injected script `postMessage`s its height; the parent accepts only messages
  whose `source` is that iframe's window.
- **CommandChips** — Show progress, Harder, Easier, Just tell me: sent as ordinary turn
  text, which the skill already understands.

### Appended system prompt (`prompt/ui-protocol.md`) — content requirements

1. You are running inside the Socrates UI; use the `socratic-tutor` skill for this session.
2. Never draw the ASCII skill map. Call `update_skill_map` whenever the skill says to
   render the map (after the diagnostic, after every level change, on "show progress").
   Use stable `id`s for skills across calls.
3. Use `show_lesson` for anything visual (tables, diagrams, worked examples); keep the
   HTML self-contained with no external resources.
4. Every question to the learner goes through `ask_question`; after calling it, end your
   message immediately.
5. Run commands and write files only inside the current working directory.
6. "save state" / "resume from:" are handled by the app; if asked, say progress is saved
   automatically.

## 4. Data flow

### New course

1. `POST /api/sessions {topic, target}` → create `meta.json` and `/data/work/<id>/`, return `id`.
2. UI opens `ws /api/ws` and sends `{type:"answer", sessionId, text:"Teach me <topic>. Target level <target>/5."}`.
3. First turn uses `--session-id <id>`; later turns use `--resume <id>`.

### One turn

```
UI ─ws {answer}─▶ server
  1. reject if a turn is already running for this session (409-style ws error)
  2. append user-answer to events.jsonl; broadcast it
  3. adapter.runTurn(...) → for each TutorEvent:
       broadcast over ws
       if not text-delta: append to events.jsonl
       if skill-map: write map.json; review.update(...)
  4. on process exit: turn-end (or error)
```

### Reopen / resume

`GET /api/sessions/:id` returns `meta`, `map` and the parsed `events.jsonl`. The UI renders
from that; the next answer continues with `--resume <id>`. The CLI keeps its transcript in
the mounted `~/.claude`, so this survives container restarts.

### Mixed review

`POST /api/reviews` creates a session with `kind:"review"` and first input listing the due
skills with their course topic and level ("Review drill: …; quiz without warning, one
question at a time; report levels with update_skill_map using the given skill ids").
`skill-map` events from a review session are mapped back by `(sourceSessionId, skillId)`
to the source courses' `map.json` and `review.json`. Skill ids in the review prompt are
namespaced `"<sessionId>:<skillId>"` to make that mapping exact.

### HTTP / WS surface

| Route | Purpose |
|---|---|
| `GET /api/health` | CLI found, version, login check |
| `GET /api/sessions` | list courses for Library |
| `POST /api/sessions` | create course |
| `GET /api/sessions/:id` | meta + map + events |
| `GET /api/review/due` | due queue |
| `POST /api/reviews` | start mixed review |
| `WS /api/ws` | client → `answer`, `cancel`; server → `TutorEvent` tagged with `sessionId` |

## 5. Error handling

| Case | Behaviour |
|---|---|
| CLI missing or not logged in | `/api/health` reports it at startup and on demand; UI shows a banner: run `claude /login` on the host, then restart |
| Process exits non-zero / crashes mid-turn | Emit `error` with the last 20 stderr lines; keep partial events; UI offers "Retry", which resends the same answer with `--resume` |
| Turn exceeds 5 min (configurable `TURN_TIMEOUT_MS`) | Kill the process, emit `error` |
| User cancels | `cancel` over ws aborts the process; emit `error {message:"cancelled"}` |
| Invalid UI-tool input | ui-mcp returns the zod error to the model; parser re-validates and drops invalid input with a log line |
| Tutor ends a turn without `ask_question` | Turn ends normally; the UI treats the last `text` as the active prompt so the composer is still usable |
| Corrupt `events.jsonl` line | Skipped on read, logged |
| Second answer during a running turn | Rejected; composer is disabled while a turn runs |

## 6. Security

- Server binds `0.0.0.0` inside the container; compose publishes only `127.0.0.1:4747`.
- No auth (single user, localhost).
- The container has full outbound internet. The tutor's Bash runs as the non-root `node`
  user inside the container; its `cwd` is the session's work dir (prompt-level rule; the
  container is the actual boundary). Only `~/.claude` and `./data` are mounted.
- Lesson HTML is untrusted: sandboxed iframe without `allow-same-origin`, CSP blocks all
  network loads, height messages are the only parent↔frame channel.

## 7. Testing

- **Unit (vitest):** stream parser against recorded fixtures, zod schemas, review
  scheduler, store (temp dir).
- **Adapter contract:** `FakeHarness` replays `fixtures/*.jsonl`; server route + ws tests
  run on it with no API calls.
- **Fixture capture:** `pnpm capture "<prompt>"` runs the real CLI with the production
  flags and saves stdout to `fixtures/`.
- **Live smoke (opt-in, `SMOKE=1`):** a real two-turn session asserting the model calls
  `update_skill_map` and `ask_question` and that the server persists them. This validates
  the main risk and is built first.
- **UI:** component tests for SkillMap, Notebook cell grouping, LessonFrame message
  filtering; one Playwright happy path (create course → answer → map updates) against
  `FakeHarness`.

## 8. Delivery

- `Dockerfile`: `node:26-slim`, `npm i -g @anthropic-ai/claude-code`, copy built
  packages, `USER node`, `EXPOSE 4747`, `CMD node packages/server/dist/main.js`.
- `compose.yaml`: mounts `~/.claude:/home/node/.claude` and `./data:/data`, port
  `127.0.0.1:4747:4747`, env `TURN_TIMEOUT_MS`.
- Dev: `pnpm dev` runs server (tsx watch) and Vite with a proxy, on the host, no Docker.

## 9. Risks

| Risk | Mitigation |
|---|---|
| Model ignores the UI tools and draws ASCII / asks in plain text | Smoke test first; strong prompt; plain-text fallback keeps the UI usable |
| Host `~/.claude` login not usable inside the Linux container (e.g. macOS Keychain-held credentials) | Health check detects it; documented fallback: `claude setup-token` and pass `CLAUDE_CODE_OAUTH_TOKEN`, or `ANTHROPIC_API_KEY`, via env |
| Per-turn startup latency (1–2 s) | Acceptable for v1; long-lived stream-json adapter later behind the same interface |
| stream-json format changes between CLI versions | Parser isolated and fixture-tested; pin the CLI version in the Dockerfile |
