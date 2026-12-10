/**
 * Live smoke test (spec §7): a real two-turn session against the `claude` CLI through the
 * HTTP + ws API. Opt-in, since it costs API usage and takes minutes:
 *
 *   pnpm -r build && SMOKE=1 pnpm vitest run packages/server/src/smoke.test.ts
 */
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage, SessionDetail, SessionMeta, StoredEvent } from "@socrates/protocol";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

const TURN_TIMEOUT_MS = 5 * 60_000;

describe.skipIf(!process.env.SMOKE)("live smoke: two real turns over HTTP + ws", () => {
  let app: FastifyInstance;
  let base: string;

  beforeAll(async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "socrates-smoke-"));
    app = await createServer(
      loadConfig({ HARNESS: "claude", DATA_DIR: dataDir, TURN_TIMEOUT_MS: `${TURN_TIMEOUT_MS}` }),
      { logger: false },
    );
    await app.listen({ host: "127.0.0.1", port: 0 });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const health = await (await fetch(`${base}/api/health`)).json();
    expect(health, "claude CLI must be installed and logged in").toMatchObject({ ok: true });
  });

  afterAll(() => app?.close());

  it(
    "persists the tutor's skill-map and question events",
    async () => {
      const created = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ topic: "binary search", target: 4 }),
      });
      expect(created.status).toBe(201);
      const meta = (await created.json()) as SessionMeta;

      const ws = new WebSocket(`${base.replace("http", "ws")}/api/ws`);
      await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
      try {
        const turn = (text: string) => runTurn(ws, meta.id, text);
        await turn("Teach me binary search. Target level 4/5.");
        await turn(
          "I have never studied this and can't answer the diagnostic. Please place me now " +
            "on the skill map and ask me the first question.",
        );
      } finally {
        ws.close();
      }

      const detail = (await (
        await fetch(`${base}/api/sessions/${meta.id}`)
      ).json()) as SessionDetail;
      const types = detail.events.map((e: StoredEvent) => e.type);
      console.info(`smoke events: ${types.join(", ")}`);
      expect(types.filter((t) => t === "user-answer")).toHaveLength(2);
      expect(types.filter((t) => t === "turn-end")).toHaveLength(2);
      expect(types).toContain("skill-map");
      expect(types).toContain("question");
      expect(detail.map?.skills.length).toBeGreaterThan(0);
    },
    2 * TURN_TIMEOUT_MS + 60_000,
  );
});

/** Sends an answer and resolves when the turn ends; fails on `error` or `rejected`. */
function runTurn(ws: WebSocket, sessionId: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      if (msg.sessionId !== sessionId) return;
      const done = (err?: Error) => {
        ws.off("message", onMessage);
        if (err) reject(err);
        else resolve();
      };
      if (msg.type === "rejected") done(new Error(`answer rejected: ${msg.reason}`));
      else if (msg.event.type === "turn-end") done();
      else if (msg.event.type === "error") {
        done(new Error(`turn failed: ${msg.event.message}\n${msg.event.detail ?? ""}`));
      }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ type: "answer", sessionId, text }));
  });
}
