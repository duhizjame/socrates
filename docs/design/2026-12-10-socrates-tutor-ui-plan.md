# Socrates — implementation plan

- **Spec:** [2026-12-10-socrates-tutor-ui-design.md](./2026-12-10-socrates-tutor-ui-design.md)
- **Visual design:** https://claude.ai/artifact/Q8h5STWCKuGbb5YEa24QZc
- **Order principle:** prove the riskiest assumption (the model reliably calls the UI
  tools through `claude -p`) before building UI on top of it. Each milestone ends in
  something runnable and a green `pnpm test`.

Conventions for every step: TypeScript strict, ESM, vitest; one commit per step
(`feat:` / `test:` / `chore:`), failing test first where the step has logic.

---

## M0 — Workspace skeleton

| # | Step | Done when |
|---|---|---|
| 0.1 | pnpm workspace with `packages/{protocol,ui-mcp,server,web}`, root `tsconfig.base.json`, vitest, eslint + prettier, `.gitignore` (`data/`, `dist/`, `node_modules/`) | `pnpm -r build` and `pnpm test` run (no tests yet) |
| 0.2 | `protocol`: zod schemas + inferred types for `Skill`, `SkillMap`, `Lesson`, `Question`, `TutorEvent`, ws client/server messages | Schema tests: valid samples parse; level 6, empty skills, html > 200 KB rejected |

## M1 — Prove the tutor ↔ UI-tool contract (risk spike)

| # | Step | Done when |
|---|---|---|
| 1.1 | `ui-mcp`: stdio MCP server (`@modelcontextprotocol/sdk`) with `update_skill_map`, `show_lesson`, `ask_question`, inputs validated by protocol schemas, zod errors returned as tool text | Unit test via in-memory transport: valid → `ok`, invalid → error text |
| 1.2 | `prompt/ui-protocol.md` per spec §3 (six rules) and `ui-mcp.json` MCP config | File reviewed against the spec list |
| 1.3 | `scripts/capture.ts` (`pnpm capture "<prompt>" [--resume id]`): runs the real CLI with the production flags, writes stdout to `fixtures/<name>.jsonl` | Two fixtures captured: diagnostic first turn, and a mid-course answer turn |
| 1.4 | Inspect fixtures; tune `ui-protocol.md` until the tutor calls `update_skill_map` after the diagnostic and `ask_question` for every question, ending the turn after it | 3 of 3 fresh captures comply; **stop and revisit the approach if not** (fallback: fenced blocks, spec §2) |

## M2 — Server core (no UI)

| # | Step | Done when |
|---|---|---|
| 2.1 | `stream/parse.ts`: line → `TutorEvent[]` per spec §3 (deltas, text, UI tools re-validated, other tools → `tool-activity`, `result` → `turn-end`) | Fixture tests: expected event sequence for each M1 fixture; garbage line ignored; invalid tool input dropped |
| 2.2 | `harness/`: `HarnessAdapter` interface; `ClaudeCliAdapter` (spawn, line splitting, AbortSignal, timeout, stderr tail on failure, `health()`); `FakeHarness` (replays fixture) | Adapter tests with a fake `claude` executable script on `PATH`: success, non-zero exit → `error` with stderr, timeout kill, abort |
| 2.3 | `store/`: create session, append/read events (skip corrupt lines), write `map.json` and `review.json` atomically | Temp-dir tests incl. a corrupt line and concurrent appends in order |
| 2.4 | `review/schedule.ts`: `INTERVAL_DAYS`, update on new map (rise/hold/drop), `dueQueue(now)` | Table-driven tests with fixed clock |
| 2.5 | `http/`: Fastify routes from spec §4 + `ws` endpoint; per-session turn lock; turn pipeline (broadcast, persist, map + review side effects); `cancel` | Route + ws tests on `FakeHarness`: create → answer → events persisted and broadcast; second answer during turn rejected; cancel |
| 2.6 | `main.ts` with config from env (`PORT`, `DATA_DIR`, `TURN_TIMEOUT_MS`, `HARNESS=claude|fake`) | `pnpm --filter server dev` serves `/api/health` |
| 2.7 | Live smoke test (`SMOKE=1`): real two-turn session through the HTTP/ws API, asserts `skill-map` and `question` events persisted | Passes locally against the real CLI |

## M3 — Web UI

Build against `HARNESS=fake` first, then the real CLI.

| # | Step | Done when |
|---|---|---|
| 3.1 | Vite + Preact app, router (`/`, `/s/:id`, `/s/:id?view=chat`), dev proxy to server, design tokens from the canvas (Inter / Newsreader / JetBrains Mono, ground `#F6F7F9`, accent `#3A49C9`, review `#9A4B00`) | `pnpm dev` shows an empty Library |
| 3.2 | `api.ts` + `useSession(id)` hook: loads `GET /api/sessions/:id`, subscribes to ws, merges live events, tracks `turnRunning`, accumulates `text-delta` into a live text block | Hook tests with a mock socket |
| 3.3 | `SkillMap` (overall %, five-segment bars, focus, review-due, misconceptions) | Component test renders levels and markers from a fixture map |
| 3.4 | `LessonFrame`: sandboxed `srcdoc` with CSP meta + height script; accepts `postMessage` only from its own frame | Tests: CSP present, `sandbox` lacks `allow-same-origin`, foreign messages ignored |
| 3.5 | `Composer` + `CommandChips`, disabled while a turn runs; error state with Retry / Cancel | Component tests |
| 3.6 | **Notebook view**: cell grouping per spec §3 (cells start at `question`; active "Your turn" cell; fallback to last `text` when no question), chapter rail from the map, `tool-activity` shown inline and collapsed | Grouping unit tests incl. the no-question fallback; visual check against canvas board B |
| 3.7 | **Chat view**: flat list + side `SkillMap`; toggle between views keeps scroll position per view | Visual check against canvas board A |
| 3.8 | **Library**: new-course form (topic, target 4/5), course cards, due-review list, health banner | Visual check against the Library board |
| 3.9 | Playwright happy path on `FakeHarness`: create course → map appears → answer → new cell | Green in CI script |

## M4 — Spaced review

| # | Step | Done when |
|---|---|---|
| 4.1 | `POST /api/reviews`: build the review prompt from `dueQueue`, namespaced skill ids `"<sessionId>:<skillId>"`, `kind:"review"` session | Route test on fake harness |
| 4.2 | Map review-session `skill-map` events back to source courses (`map.json` + `review.json`) | Unit test: level change in review updates the right course and skill |
| 4.3 | Library "Run a mixed review" → opens the review session in Notebook view | Manual run against the real CLI |

## M5 — Docker and docs

| # | Step | Done when |
|---|---|---|
| 5.1 | Multi-stage `Dockerfile` (build with pnpm, run on `node:26-slim`, pinned `@anthropic-ai/claude-code` version, `USER node`) | `docker build` succeeds; image < 400 MB |
| 5.2 | `compose.yaml` (mounts `~/.claude`, `./data`; `127.0.0.1:4747`; `env_file: .env` optional for `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`) | `docker compose up` → health green on this Mac, or the banner explains the token fallback |
| 5.3 | Verify host-login reuse in the container; if Keychain-only, document `claude setup-token` → `.env` | Full course turn works from the container |
| 5.4 | `README.md`: what it is, quick start (Docker and dev), how it uses the skill, data layout, troubleshooting | A fresh clone can follow it to a working session |

## Definition of done (v1)

All spec §1 success criteria verified by hand in the container:

1. New course → diagnostic → skill map in UI.
2. Questions are answerable cells; composer locked during turns.
3. Restart container, reopen course → history intact, conversation continues.
4. Review queue updates; mixed review writes levels back.
5. A lesson containing `fetch("https://example.com")` and `<img src="https://…">` loads nothing (DevTools network tab).

## Rough sizing

| Milestone | Estimate |
|---|---|
| M0–M1 | 0.5–1 day (M1.4 tuning is the unknown) |
| M2 | 1–1.5 days |
| M3 | 2–3 days |
| M4 | 0.5 day |
| M5 | 0.5 day |
