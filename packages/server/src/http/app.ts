import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import {
  ClientMessage,
  CreateSessionRequest,
  type ServerMessage,
  type SessionDetail,
} from "@socrates/protocol";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import WebSocket from "ws";
import type { HarnessAdapter } from "../harness/index.js";
import { MAX_REVIEW_SKILLS, REVIEW_TOPIC, reviewPrompt } from "../review/mixed.js";
import { dueQueue } from "../review/schedule.js";
import type { Store } from "../store/store.js";
import { TurnRunner } from "./turns.js";

export interface AppOptions {
  store: Store;
  harness: HarnessAdapter;
  /** Built web UI to serve at `/`, with index.html as the fallback for client routes. */
  staticDir?: string;
  now?: () => Date;
  logger?: FastifyServerOptions["logger"];
}

/** REST + WebSocket API of spec §4. */
export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const { store, harness, now = () => new Date() } = opts;
  const app = Fastify({ logger: opts.logger ?? true });
  await app.register(fastifyWebsocket);

  const clients = new Set<WebSocket>();
  const send = (socket: WebSocket, data: string) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(data);
  };
  const turns = new TurnRunner({
    store,
    harness,
    now,
    broadcast: (message) => {
      const data = JSON.stringify(message);
      clients.forEach((socket) => send(socket, data));
    },
    log: (message) => app.log.warn(message),
  });
  app.addHook("onClose", () => turns.close());

  app.get("/api/health", () => harness.health());

  app.get("/api/sessions", () => store.listSessions());

  app.post("/api/sessions", async (req, reply) => {
    const body = CreateSessionRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.message });
    let contextDir: string | undefined;
    if (body.data.contextDir) {
      const resolved = await resolveContextDir(body.data.contextDir);
      if (!resolved) {
        return reply
          .code(400)
          .send({ error: `context folder not found or not a directory: ${body.data.contextDir}` });
      }
      contextDir = resolved;
    }
    return reply
      .code(201)
      .send(await store.createSession({ ...body.data, contextDir, kind: "course" }));
  });

  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    const { id } = req.params;
    const meta = await store.findMeta(id);
    if (!meta) return reply.code(404).send({ error: "unknown session" });
    const [map, events] = await Promise.all([store.readMap(id), store.readEvents(id)]);
    return { meta, map, events, turnRunning: turns.isRunning(id) } satisfies SessionDetail;
  });

  const due = async () => {
    const [review, sessions] = await Promise.all([store.readReview(), store.listSessions()]);
    return dueQueue(review, sessions, now());
  };

  app.get("/api/review/due", due);

  // Mixed review (spec §4): a `review` session whose first turn drills the soonest-due
  // skills, under namespaced ids that let its skill maps be written back to the courses.
  app.post("/api/reviews", async (_req, reply) => {
    const items = (await due()).slice(0, MAX_REVIEW_SKILLS);
    if (items.length === 0) return reply.code(409).send({ error: "nothing is due for review" });
    const meta = await store.createSession({ topic: REVIEW_TOPIC, target: 5, kind: "review" });
    const rejected = await turns.answer(meta.id, reviewPrompt(items));
    if (rejected) throw new Error(`could not start the review: ${rejected}`);
    return reply.code(201).send(meta);
  });

  app.get("/api/ws", { websocket: true }, (socket) => {
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
    socket.on("message", async (data) => {
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        /* left undefined: fails validation below */
      }
      const parsed = ClientMessage.safeParse(json);
      if (!parsed.success) {
        app.log.warn(`ws: ignoring invalid client message: ${parsed.error.message}`);
        return;
      }
      const msg = parsed.data;
      if (msg.type === "cancel") return turns.cancel(msg.sessionId);
      const reason = await turns.answer(msg.sessionId, msg.text);
      if (reason) {
        const rejected: ServerMessage = { type: "rejected", sessionId: msg.sessionId, reason };
        send(socket, JSON.stringify(rejected));
      }
    });
  });

  if (opts.staticDir) {
    await app.register(fastifyStatic, { root: opts.staticDir });
    app.setNotFoundHandler((req, reply) =>
      req.method === "GET" && !req.url.startsWith("/api/")
        ? reply.sendFile("index.html")
        : reply.code(404).send({ error: "not found" }),
    );
  }

  return app;
}

/** Expands a leading `~` and verifies the path exists and is a directory; null otherwise. */
async function resolveContextDir(raw: string): Promise<string | null> {
  const expanded =
    raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  const resolved = resolve(expanded);
  try {
    return (await stat(resolved)).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}
