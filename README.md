# Socrates

Socrates is a local web UI for the `socratic-tutor` Claude Code skill. It drives the `claude` CLI under the hood while giving the learner a dedicated browser workspace:

- **Live skill map** — tracks subskills, levels (0–5), current focus, and observed misconceptions as the tutor updates them.
- **Sandboxed HTML lessons** — renders diagrams, worked examples, tables, and interactive demos inline with no network access.
- **Auto-saved, resumable sessions** — every turn is persisted locally so you can close the browser or restart the server and pick up where you left off.
- **Cross-course spaced-review queue** — schedules due subskills across courses and lets you run mixed-review sessions that write updated mastery back to the source courses.
- **Notebook and Chat views** — switch between a structured notebook view (latest lesson, current question, and skill map) and a linear chat transcript.

---

## Screenshots

### Library view

Start a new diagnostic (with an optional read-only context folder), resume active courses, or run a cross-course spaced-review session.

![Socrates library view showing course launcher, active courses, and spaced-review queue](docs/assets/library-view.png)

### Notebook view

Browse subskills as chapters alongside observed misconceptions and structured study notes.

![Socrates notebook view showing subskill chapters and misconceptions](docs/assets/notebook-view.png)

### Chat view

Work through Socratic questions and challenges in a linear transcript paired with the live skill map.

![Socrates chat view showing a Socratic question prompt and the live skill map](docs/assets/chat-view.png)

---

## Quick start (Docker)

### Prerequisites

- Docker and Docker Compose
- The `socratic-tutor` skill installed under `~/.claude/skills/socratic-tutor` (as a real directory, not a symlink pointing outside `~/.claude/skills` — see [Troubleshooting](#troubleshooting))

### 1. Configure authentication

The container does **not** share your host `~/.claude` (only `~/.claude/skills`, read-only), so it cannot reuse a host `claude /login` session on any OS. Copy `.env.example` and provide a token:

```bash
cp .env.example .env
claude setup-token
```

Paste the token into `.env` as `CLAUDE_CODE_OAUTH_TOKEN=...` (or set `ANTHROPIC_API_KEY=...` for API billing).

### 2. Start Socrates

```bash
docker compose up --build
# or run in the background:
docker compose up --build -d
```

Open **http://127.0.0.1:4747** in your browser. The image has a `HEALTHCHECK` on `/api/health` (`docker compose ps` shows `healthy`).

The default image ships no test fixtures. For a demo image on the recorded fake harness (no API calls), build the `fake` target: `docker build --target fake -t socrates:fake .`

---

## Quick start (local dev, no Docker)

### Prerequisites

- Node.js `>=26`
- `pnpm@12.28.0` (e.g. via `corepack enable`)
- `claude` CLI installed and logged in on the host (`claude auth status`)
- `socratic-tutor` skill installed under `~/.claude/skills/socratic-tutor`

### Install, build, and run

```bash
pnpm install
pnpm build
pnpm dev
```

`pnpm dev` first builds `@socrates/protocol` and `@socrates/ui-mcp` (the CLI runs the UI MCP server from `packages/ui-mcp/dist/main.js`, so a fresh clone works without a prior `pnpm build`), then starts both the Fastify API server (`http://127.0.0.1:4747`) and the Vite dev server (`http://127.0.0.1:5173`, which proxies `/api` to the server), with `protocol` and `ui-mcp` rebuilt on change. Open **http://127.0.0.1:5173** during development.

To work on the UI without making real Claude API calls, run with the fixture-backed fake harness:

```bash
HARNESS=fake pnpm dev
```

To run locally with the Antigravity CLI (`agy`) instead of Claude Code (using your host `agy login`):

```bash
HARNESS=agy pnpm dev
```

### Useful scripts

| Command             | What it does                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------- |
| `pnpm build`        | Build all workspace packages (`protocol`, `ui-mcp`, `server`, `web`)                                    |
| `pnpm dev`          | Build `protocol` + `ui-mcp`, then run the server, Vite and the `protocol`/`ui-mcp` watchers in parallel |
| `pnpm test`         | Run unit and integration tests with Vitest                                                              |
| `SMOKE=1 pnpm test` | Run tests including live `claude` CLI smoke tests                                                       |
| `pnpm e2e`          | Run Playwright end-to-end tests against the fake harness                                                |
| `pnpm typecheck`    | Run TypeScript type checks across all packages                                                          |
| `pnpm lint`         | Run ESLint across the repository                                                                        |
| `pnpm capture`      | Build and capture golden `claude` stream-json fixtures (`scripts/capture.ts`)                           |

---

## How it uses the `socratic-tutor` skill

Socrates keeps all teaching logic inside the `socratic-tutor` skill. On each learner turn, the server spawns one `claude -p` process in the session's working directory:

- **Session continuity:** passes `--session-id <id>` on the first turn and `--resume <id>` on subsequent turns so Claude Code maintains full conversation memory.
- **UI protocol prompt:** appends [`prompt/ui-protocol.md`](prompt/ui-protocol.md) via `--append-system-prompt-file`, instructing the tutor to use `socratic-tutor` and route visual/structured output through the UI tools instead of ASCII art.
- **Dedicated UI MCP server:** generates `ui-mcp.json` at startup and passes `--mcp-config` with `--strict-mcp-config` (plus `--settings '{"disableAllHooks":true}'` so personal hooks don't interfere). The stdio `ui-mcp` server exposes three tools:
  - `update_skill_map` — publishes the full skill map (subskills, levels, focus, misconceptions).
  - `show_lesson` — sends self-contained HTML for diagrams, tables, worked examples, or small interactive demos.
  - `ask_question` — sends the single Socratic question or exercise for the turn.

### Security model

- **Localhost only:** `compose.yaml` binds the container port strictly to `127.0.0.1:4747` (and local dev defaults `HOST=127.0.0.1`).
- **Non-root container:** the runtime image runs as the unprivileged `node` user with writable `/data` and `/home/node/.claude` directories.
- **Container Claude state is isolated from the host:** `/home/node/.claude` is the named Docker volume `claude-state`, and only `~/.claude/skills` is bind-mounted, read-only. A prompt-injected tutor inside the container cannot write hooks or settings into your host `~/.claude/settings.json`.
- **Read-only context directories in Docker:** to let a session read a host project (`contextDir`), mount it read-only and point the session at the container path, e.g. add `- ~/code/my-project:/context/my-project:ro` under `volumes:` in `compose.yaml` and use `/context/my-project` as the context directory.
- **Sandboxed lessons:** tutor HTML is rendered inside an `<iframe sandbox="allow-scripts">` (never `allow-same-origin`) with a strict CSP (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'`). The frame document is assembled with `DOMParser`: every lesson `<meta>`, `<base>`, and `<noscript>` element is removed, lesson styles are merged into the frame `<head>`, and the lesson body is placed in a single wrapper, so link navigation, form submission, and all network access are blocked.

---

## Data layout

All Socrates state lives under `./data` on the host (mounted at `/data` in Docker):

```text
data/
├── sessions/
│   └── <session-id>/
│       ├── meta.json      # Session metadata (topic, target level, kind, timestamps, status)
│       ├── events.jsonl   # Append-only log of stored tutor and learner events
│       ├── map.json       # Latest skill map snapshot for the session
│       └── harness/       # Adapter bookkeeping kept out of the tutor's view (agy conversation id, ui-mcp call log)
├── review.json            # Cross-course spaced-review schedule and due state
├── work/
│   └── <session-id>/      # Working directory passed to `claude -p` for hands-on exercises
└── ui-mcp.json            # Generated MCP server config pointing to @socrates/ui-mcp
```

Claude Code's own CLI transcripts live in `~/.claude` for local dev, and in the named Docker volume `claude-state` (mounted at `/home/node/.claude`) in Docker. Because both `./data` and that volume persist outside the container, sessions resume cleanly across server and container restarts (`docker compose restart`, or `down`/`up` without `-v`). Running `docker compose down -v` deletes the volume and with it the CLI transcripts, so existing sessions can no longer `--resume`.

> **Upgrading from an older `compose.yaml` that mounted the host `~/.claude`:** CLI transcripts for sessions created before the switch live in the host `~/.claude/projects/` and are not visible in the new volume, so those sessions start a fresh CLI conversation on their next turn (Socrates' own `data/` history is unaffected).

---

## Configuration

| Variable                  | Default                           | Description                                                                                                         |
| ------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `HOST`                    | `127.0.0.1` (`0.0.0.0` in Docker) | Interface the Fastify server binds to.                                                                              |
| `PORT`                    | `4747`                            | Port the Fastify server listens on.                                                                                 |
| `DATA_DIR`                | `./data` (`/data` in Docker)      | Directory for sessions, review state, work dirs, and `ui-mcp.json`.                                                 |
| `TURN_TIMEOUT_MS`         | `300000` (5 min)                  | Per-turn timeout in milliseconds before `claude -p` is terminated.                                                  |
| `SESSION_IDLE_MS`         | `900000` (15 min)                 | Idle TTL in milliseconds before a warm CLI session process is evicted; the next turn resumes via `--resume`.        |
| `HARNESS`                 | `claude`                          | Harness implementation: `claude` (Claude Code CLI), `agy` (Antigravity CLI), or `fake` (fixture replay for UI dev). |
| `AGY_MODEL`               | —                                 | Optional model override passed to `agy --model` when `HARNESS=agy`.                                                 |
| `CLAUDE_CODE_OAUTH_TOKEN` | —                                 | OAuth token from `claude setup-token` (Docker authentication; the container does not use host credentials).         |
| `ANTHROPIC_API_KEY`       | —                                 | Anthropic API key alternative to `CLAUDE_CODE_OAUTH_TOKEN`.                                                         |

---

## Troubleshooting

### Health banner says Claude CLI is not logged in (Docker)

The container keeps its own Claude state in the `claude-state` volume and does not see host credentials (on macOS they live in the Keychain anyway). Generate a token on the host and pass it via `.env`:

```bash
cp .env.example .env
claude setup-token
# Add CLAUDE_CODE_OAUTH_TOKEN=<token> to .env
docker compose up -d
```

### `socratic-tutor` skill is not found inside the container

Docker only mounts `~/.claude/skills` (read-only) into `/home/node/.claude/skills`. If `~/.claude/skills/socratic-tutor` is a symlink pointing outside `~/.claude/skills` (for example, to `~/.agents/skills/socratic-tutor`), the symlink target does not exist inside the container. Replace it with a real directory copy under `~/.claude/skills/socratic-tutor` (or mount the target directory into the container as well, read-only) and restart.

### Turns time out

Long explanations or tool-heavy exercises can exceed the default 5-minute limit (`300000` ms). Increase `TURN_TIMEOUT_MS` in `.env` (for Docker) or in your shell environment (for local dev), e.g. `TURN_TIMEOUT_MS=600000`.

### Cancelling or retrying a failed turn

You can cancel an in-flight turn from the UI (the server sends `SIGTERM` to `claude -p`, followed by `SIGKILL` after a short grace period). If a turn fails or times out, simply resend or retry from the input bar — the session state and prior turns remain intact.

### Corrupt lines in `events.jsonl`

`events.jsonl` is append-only. If a crash or manual edit leaves a malformed JSON line, Socrates skips the invalid line on load, logs a warning (`store: skipping corrupt event line ...`), and continues rendering the rest of the session. You can safely delete the broken line from `data/sessions/<id>/events.jsonl` to silence the warning.
