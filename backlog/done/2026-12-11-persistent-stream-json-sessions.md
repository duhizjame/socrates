# Persistent `--input-format stream-json` sessions for CLI harnesses

## Goal

Eliminate per-turn CLI process startup, `ui-mcp` cold-start, and `--resume` conversation reload overhead in `ClaudeCliAdapter` and `AgyCliAdapter` by keeping one warm `--input-format stream-json --output-format stream-json` process per active session, reclaimed automatically after an idle TTL and transparently falling back to `--resume` when needed.

## Current state

Today, every learner turn spawns a brand-new CLI subprocess and tears it down at the end of the turn:

- [packages/server/src/harness/spawn-jsonl.ts](file:///Users/cole/Desktop/personal/socrates/packages/server/src/harness/spawn-jsonl.ts) (`runJsonlTurn`) spawns `claude` or `agy` with `stdio: ["ignore", "pipe", "pipe"]`, reads stdout until process exit, and kills the process group in `finally`.
- [packages/server/src/harness/claude-cli.ts](file:///Users/cole/Desktop/personal/socrates/packages/server/src/harness/claude-cli.ts) + [packages/server/src/harness/claude-args.ts](file:///Users/cole/Desktop/personal/socrates/packages/server/src/harness/claude-args.ts) pass `-p <input>` with `--session-id <id>` (first turn) or `--resume <id>` (later turns), rewriting the per-session MCP config every turn.
- [packages/server/src/harness/agy-cli.ts](file:///Users/cole/Desktop/personal/socrates/packages/server/src/harness/agy-cli.ts) + [packages/server/src/harness/agy-args.ts](file:///Users/cole/Desktop/personal/socrates/packages/server/src/harness/agy-args.ts) pass `-p <input>` with `--resume <conversationId>` on later turns, re-staging the workspace plugin and truncating `agy-ui-events.jsonl` on every turn.
- [packages/server/src/harness/adapter.ts](file:///Users/cole/Desktop/personal/socrates/packages/server/src/harness/adapter.ts) (`HarnessAdapter`) has only `runTurn` and `health`, with no session-close or adapter-shutdown hooks.
- Leaving this as-is means every single turn pays full CLI boot + MCP server startup + conversation deserialization latency (especially heavy for `agy`, which boots a language server per invocation).
- The original design doc ([docs/design/2026-12-10-socrates-tutor-ui-design.md](file:///Users/cole/Desktop/personal/socrates/docs/design/2026-12-10-socrates-tutor-ui-design.md#L44)) explicitly anticipated replacing one-process-per-turn with a long-lived `--input-format stream-json` process behind `HarnessAdapter`.

## Approach

### Chosen approach

Introduce a shared `JsonlSessionPool` (`packages/server/src/harness/jsonl-pool.ts`) used by both `ClaudeCliAdapter` and `AgyCliAdapter`:

1. **One warm process per active `sessionId`:** Spawn the CLI with `stdio: ["pipe", "pipe", "pipe"]`, `detached: true`, and `--input-format stream-json --output-format stream-json`. Only spawn on cold start (first turn, after idle eviction, after a crash/cancel/error, or after server restart), passing `--resume` when the conversation already exists.
2. **Per-turn framing over stdin/stdout:** Write one NDJSON user message line to `child.stdin`, then read lines from `child.stdout` via a persistent line reader until the turn parser emits a terminal event (`turn-end` or `error`).
3. **Keep warm only on clean `turn-end`:** If a turn finishes with `turn-end`, leave the process alive and start an idle timer (`SESSION_IDLE_MS`, default `900_000` ms / 15 min, `.unref()`'d). On any error (abort/cancel, turn timeout, CLI result error, unexpected EOF/crash, or early consumer break), tear down the process group (`SIGTERM` → grace → `SIGKILL`) and evict the entry so the next turn starts cleanly with `--resume`.
4. **Adapter lifecycle hooks:** Add optional `closeSession?(sessionId: string): Promise<void>` and `close?(): Promise<void>` to `HarnessAdapter`. `TurnRunner.delete` calls `closeSession` before removing session directories on disk; `TurnRunner.close` calls `close` on Fastify shutdown.
5. **`agy` event log continuity:** Own `UiEventLogReader` per warm `agy` process rather than per turn. Stage the workspace plugin and initialize/truncate `agy-ui-events.jsonl` only when spawning a new process; across warm turns, keep advancing `UiEventLogReader`'s byte offset while creating a fresh `AgyStreamParser` per turn (so turn timing and per-turn text state reset cleanly).

### Rejected alternatives

- **Per-adapter custom process loops (no shared pool):** Duplicates tricky process-group teardown, stdin backpressure, line buffering, idle-timer management, and timeout/abort racing across both adapters.
- **ACP (`agy acp`):** Native structured protocol for `agy`, but `claude` CLI does not natively speak ACP, forcing two divergent transport layers.
- **Official SDKs (`@anthropic-ai/claude-agent-sdk` / `google-antigravity`):** Antigravity's SDK is Python-only while Socrates is Node/TypeScript, breaking the single-runtime server design.
- **Idle TTL + LRU cap / no idle eviction:** User chose idle TTL only — simpler than LRU eviction while still bounding lifetime of unused processes.

### Explicit assumptions

- Both `claude` and `agy` stay alive between turns when `stdin` remains open under `--input-format stream-json --output-format stream-json`, emitting one terminal `result` record per stdin user message.
- `TurnRunner` enforces at most one in-flight turn per `sessionId` at a time, so `JsonlSessionPool` never receives concurrent `runTurn` calls for the same `sessionId`.
- Exact stdin NDJSON payload shapes and CLI flag combinations for both `claude` and `agy` will be verified in T1 before writing the adapters.

## Impact

| Component                 | Impact                                                                                                                                                                                                                                 | Files                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Harness adapter contract  | Add optional `closeSession?(sessionId)` and `close?()` (backward-compatible)                                                                                                                                                           | `packages/server/src/harness/adapter.ts`                                                                                                                                                                                                                                                                                                              |
| Shared JSONL session pool | **New** `JsonlSessionPool` managing warm processes, turn framing, timeouts, aborts, idle TTL, and process-group teardown                                                                                                               | `packages/server/src/harness/jsonl-pool.ts`, `packages/server/src/harness/index.ts`                                                                                                                                                                                                                                                                   |
| Claude CLI args & adapter | **Breaking (internal export)**: `claudeTurnArgs` → session-spawn args (`-p --input-format stream-json`, no inline prompt); `ClaudeCliAdapter` delegates to `JsonlSessionPool`                                                          | `packages/server/src/harness/claude-args.ts`, `packages/server/src/harness/claude-cli.ts`                                                                                                                                                                                                                                                             |
| Agy CLI args & adapter    | **Breaking (internal export)**: `agyTurnArgs` → session-spawn args (`--input-format stream-json`, no `-p <input>`); `AgyCliAdapter` delegates to `JsonlSessionPool` and scopes `UiEventLogReader` + plugin staging to process lifetime | `packages/server/src/harness/agy-args.ts`, `packages/server/src/harness/agy-cli.ts`                                                                                                                                                                                                                                                                   |
| Legacy one-shot spawner   | Remove `spawn-jsonl.ts` once both adapters migrate (or keep only if shared helpers are extracted from it)                                                                                                                              | `packages/server/src/harness/spawn-jsonl.ts`                                                                                                                                                                                                                                                                                                          |
| Server config & wiring    | Add `sessionIdleMs` (`SESSION_IDLE_MS`, default `900_000`) to `Config` and pass to both adapters; document in `.env.example`                                                                                                           | `packages/server/src/config.ts`, `packages/server/src/server.ts`, `.env.example`                                                                                                                                                                                                                                                                      |
| Turn runner lifecycle     | Call `harness.closeSession?.(sessionId)` in `TurnRunner.delete` and `harness.close?.()` in `TurnRunner.close`                                                                                                                          | `packages/server/src/http/turns.ts`                                                                                                                                                                                                                                                                                                                   |
| Tests & fake CLIs         | Update `fake-claude.mjs` and `fake-agy.mjs` to speak `--input-format stream-json` multi-turn NDJSON; add unit tests for `JsonlSessionPool`, idle eviction, crash/cancel recovery, and lifecycle hooks                                  | `packages/server/test/fake-claude.mjs`, `packages/server/test/fake-agy.mjs`, `packages/server/src/harness/jsonl-pool.test.ts`, `packages/server/src/harness/harness.test.ts`, `packages/server/src/harness/agy-cli.test.ts`, `packages/server/src/harness/args.test.ts`, `packages/server/src/config.test.ts`, `packages/server/src/http/app.test.ts` |

## Risks

| Risk                                                                                                                                                                                                                                                 | Likelihood | Impact | Mitigation                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agy` or `claude` `--input-format stream-json` stdin JSON schema or flag requirements differ from documented examples (e.g. `agy` rejects `-p` without an argument, or expects `{"type":"user","content":...}` vs `{"type":"user","message":{...}}`) | Med        | High   | Gate implementation on **T1**: empirically verify live CLI flags, stdin schema, and multi-turn stdout framing for both binaries before implementing T3/T4.                                          |
| A warm process dies silently between turns (OOM, upstream disconnect, signal), causing the next turn's `stdin.write` to throw `EPIPE` or hit immediate EOF                                                                                           | Med        | Med    | Listen for `exit`/`close` on warm processes to eagerly remove dead entries from the pool; if `stdin.write` still fails with `EPIPE` before any output, transparently respawn once with `--resume`.  |
| Orphaned child processes (`ui-mcp`, `agy` language server) survive idle eviction, session delete, or server shutdown                                                                                                                                 | Med        | High   | Keep `detached: true` + process-group kill (`SIGTERM` → grace → `SIGKILL` on `-pid`, plus `SIGKILL` on `exit`), wire `closeSession` into `TurnRunner.delete` and `close` into Fastify `onClose`.    |
| `agy-ui-events.jsonl` truncation or offset mismatch across warm turns causes `UiEventLogReader` to miss or mis-pair tool payloads                                                                                                                    | Low        | Med    | Truncate `agy-ui-events.jsonl` only on process spawn; retain a single `UiEventLogReader` per warm `agy` process and close it only when that process exits.                                          |
| `readline` / stdout buffering drops or mixes lines across consecutive turns on the same persistent stdout stream                                                                                                                                     | Low        | High   | Use one async line queue/puller per warm process (never creating a new `readline.createInterface` per turn on the same `child.stdout`), stopping consumption strictly on the turn's terminal event. |

## Dependencies

- **Blocking:** T1 (empirical verification of `claude` and `agy` `--input-format stream-json` flags and stdin NDJSON message formats on the target CLI versions).
- **External:** Installed `claude` and `agy` CLIs supporting `--input-format stream-json --output-format stream-json` (already confirmed in `agy --help` and Claude CLI docs).
- **Internal:** `TurnRunner.delete` and `TurnRunner.close` must invoke the new optional `HarnessAdapter` lifecycle hooks so warm processes never leak or lock deleted session directories.

## Acceptance criteria

### AC-1: Warm process reuse across consecutive turns

**Given** an active session with `ClaudeCliAdapter` or `AgyCliAdapter`
**When** two consecutive turns run for the same `sessionId` within `sessionIdleMs`
**Then** the CLI binary is spawned exactly once, turn 2 is sent as a single NDJSON line on the existing process's `stdin`, and both turns stream their full `TutorEvent` sequences ending in `turn-end`.

### AC-2: Idle TTL eviction and transparent `--resume` recovery

**Given** a session whose turn 1 completed with `turn-end` and left a warm process running
**When** `sessionIdleMs` elapses with no new turn
**Then** the warm process (and its process group) is terminated and removed from the pool; and when turn 2 later arrives with `isFirst: false`, a fresh CLI process is spawned with `--resume <id>` (Claude: `sessionId`; Agy: saved `conversationId`) and completes normally.

### AC-3: Cancellation, timeout, and CLI error evict the warm process

**Given** a running turn on a warm process
**When** the turn's `AbortSignal` aborts, or `timeoutMs` elapses, or the CLI emits a terminal `error` result, or the process exits unexpectedly mid-turn
**Then** the turn yields the matching terminal `error` event (`cancelled`, `turn timed out after <N>s`, CLI error, or exit/no-result error), the process group is killed and evicted from the pool, and a subsequent turn spawns a fresh process.

### AC-4: Unexpected death between turns recovers cleanly

**Given** a warm process that exits unexpectedly while idle between turns
**When** the next turn arrives for that `sessionId`
**Then** the pool detects the dead process, spawns a fresh process with `--resume <id>`, and completes the turn without surfacing an `EPIPE` error to the learner.

### AC-5: Session deletion and server shutdown terminate warm processes

**Given** one or more sessions with idle warm processes in the pool
**When** `TurnRunner.delete(sessionId, remove)` is called for a session, or `TurnRunner.close()` is called on server shutdown
**Then** `harness.closeSession(sessionId)` kills that session's warm process before `remove()` runs, and `harness.close()` kills all remaining warm processes before shutdown resolves.

### AC-6: `AgyCliAdapter` preserves untruncated `ui-mcp` payloads across warm turns

**Given** a warm `AgyCliAdapter` process handling multiple turns that each invoke `ui-mcp` tools (`show_lesson`, `ask_question`, `update_skill_map`)
**When** turn 1 and turn 2 both log full payloads to `agy-ui-events.jsonl`
**Then** `agy-ui-events.jsonl` is not truncated on turn 2, `UiEventLogReader` resolves each turn's untruncated payloads without losing offset or mis-pairing, and `AgyStreamParser` reports independent per-turn durations and text blocks.

### AC-7: Configuration of `SESSION_IDLE_MS`

**Given** `loadConfig(env)` in `packages/server/src/config.ts`
**When** `SESSION_IDLE_MS` is unset, set to a positive integer, or set to an invalid value (`0`, `-1`, `"abc"`)
**Then** `config.sessionIdleMs` defaults to `900_000`, parses the positive integer when valid, and throws an Error naming `SESSION_IDLE_MS` when invalid.

### AC-8: Security & tool restrictions remain unchanged

**Given** the updated `claudeSessionArgs` and `agySessionArgs`
**When** spawning a new session process
**Then** `claude` still restricts tools to `Read,Glob,Grep,WebSearch,WebFetch,Skill`, disallows `Bash,Edit,Write,NotebookEdit`, keeps `--permission-mode default` and `--strict-mcp-config`, and `agy` still passes the read-only `--settings` permissions denying `command(*)`, `write_file(*)`, `edit_file(*)`.

## Tasks

- [x] **T1 (Blocking)** — Verify live `--input-format stream-json --output-format stream-json` CLI flags and exact stdin NDJSON user-message schemas for both `claude` and `agy` (including multi-turn behavior and `--resume` interaction), and record the exact verified wire formats in code comments / adapter constants.
- [x] **T2** — Add `sessionIdleMs` (`SESSION_IDLE_MS`, default `900_000`) to `Config` in `packages/server/src/config.ts`, update `.env.example`, and add tests in `packages/server/src/config.test.ts` — satisfies AC-7.
- [x] **T3** — Extend `HarnessAdapter` (`packages/server/src/harness/adapter.ts`) with optional `closeSession?(sessionId: string): Promise<void>` and `close?(): Promise<void>`, and wire them into `TurnRunner.delete` and `TurnRunner.close` in `packages/server/src/http/turns.ts` (with tests in `packages/server/src/http/app.test.ts`) — satisfies AC-5.
- [x] **T4** — Implement `JsonlSessionPool` (`packages/server/src/harness/jsonl-pool.ts`) with single-reader stdout line queue, stdin turn writer, per-turn timeout & abort handling, process-group teardown, idle TTL eviction, dead-process detection, and `closeSession`/`close` methods, plus comprehensive unit tests (`packages/server/src/harness/jsonl-pool.test.ts`) — satisfies AC-1, AC-2, AC-3, AC-4, AC-5.
- [x] **T5** — Update `claude-args.ts`, `claude-cli.ts`, `test/fake-claude.mjs`, `args.test.ts`, and `harness.test.ts` to use `JsonlSessionPool` with `--input-format stream-json` (depends on T1, T3, T4) — satisfies AC-1, AC-2, AC-3, AC-4, AC-8.
- [x] **T6** — Update `agy-args.ts`, `agy-cli.ts`, `test/fake-agy.mjs`, `args.test.ts`, and `agy-cli.test.ts` to use `JsonlSessionPool` with `--input-format stream-json`, scoping plugin staging and `UiEventLogReader` to warm process lifetime while instantiating a fresh `AgyStreamParser` per turn (depends on T1, T3, T4) — satisfies AC-1, AC-2, AC-3, AC-4, AC-6, AC-8.
- [x] **T7** — Wire `config.sessionIdleMs` into `createHarness` in `packages/server/src/server.ts`, remove obsolete `spawn-jsonl.ts` (if unused), and run the full test suite (`pnpm test`, typecheck, lint) + a live multi-turn smoke check (depends on T2, T5, T6) — satisfies AC-1 through AC-8.

## Out of scope

- LRU cap on maximum concurrent warm processes (revisit only if RAM usage with many open courses becomes an issue).
- In-protocol turn cancellation without killing the warm process (killing + `--resume` on cancel is simpler and matches current semantics).
- ACP (`agy acp`) transport or SDK-based adapters (`@anthropic-ai/claude-agent-sdk`, `google-antigravity`).
- Changes to the WebSocket protocol, frontend UI, or session storage schema.
