import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import {
  ClientMessage,
  CreateSessionRequest,
  type Health,
  type ServerMessage,
  type SessionDetail,
} from "@socrates/protocol";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import WebSocket from "ws";
import type { HarnessAdapter } from "../harness/index.js";
import { MAX_REVIEW_SKILLS, REVIEW_TOPIC, reviewPrompt } from "../review/mixed.js";
import { dueQueue } from "../review/schedule.js";
import { deleteSession } from "../review/writeback.js";
import type { Store } from "../store/store.js";
import { courseTopic } from "./opening.js";
import { TurnRunner } from "./turns.js";

export interface AppOptions {
  store: Store;
  harness: HarnessAdapter;
  /** Built web UI to serve at `/`, with index.html as the fallback for client routes. */
  staticDir?: string;
  now?: () => Date;
  logger?: FastifyServerOptions["logger"];
  /**
   * Hostnames accepted in `Host`/`Origin` besides the loopback ones, e.g. an explicitly
   * configured `HOST`. Wildcard bind addresses (`0.0.0.0`, `::`) are ignored.
   */
  allowedHosts?: readonly string[];
  /** Home directory for `~` expansion and the sensitive-path checks (default `os.homedir()`). */
  homeDir?: string;
  /** How often ws clients are pinged; one that misses a pong by the next ping is dropped. */
  heartbeatMs?: number;
  /** How long a harness health check is reused (default 30 s; `?refresh=1` skips it). */
  healthTtlMs?: number;
}

const HEARTBEAT_MS = 30_000;
/** Each check spawns the CLI (twice): reuse one for every page and tab for a while. */
const HEALTH_TTL_MS = 30_000;
/** How long shutdown waits for ws clients to finish the close handshake before cutting them. */
const WS_CLOSE_GRACE_MS = 1_000;

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const WILDCARD_HOSTS = new Set(["0.0.0.0", "[::]"]);
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The URL-normalized hostname of a `Host` header or bare host (`::1` → `[::1]`); null if invalid. */
function hostnameOf(host: string): string | null {
  const bare =
    host.includes(":") && !host.startsWith("[") && host.indexOf(":") !== host.lastIndexOf(":");
  try {
    const url = new URL(`http://${bare ? `[${host}]` : host}`);
    return url.username || url.password || url.pathname !== "/" ? null : url.hostname;
  } catch {
    return null;
  }
}

/**
 * Why `req` must be refused, or null to let it through. Every request needs a loopback (or
 * configured) `Host`, which defeats DNS rebinding; ws upgrades and mutating `/api/*` calls
 * also need an `Origin` on such a host, which defeats cross-site requests and CSWSH. A missing
 * `Origin` is accepted only from non-browser clients, recognised by the absence of
 * `Sec-Fetch-Site`.
 */
function rejectReason(
  req: { method: string; url: string; headers: Record<string, string | string[] | undefined> },
  allowed: ReadonlySet<string>,
): string | null {
  const { host, origin } = req.headers;
  if (typeof host === "string" && !allowed.has(hostnameOf(host) ?? "")) return "host not allowed";
  const isWsUpgrade = typeof req.headers.upgrade === "string";
  const guarded = req.url.startsWith("/api/") && (isWsUpgrade || MUTATING_METHODS.has(req.method));
  if (!guarded) return null;
  if (origin === undefined) {
    return req.headers["sec-fetch-site"] === undefined ? null : "origin required";
  }
  if (typeof origin !== "string") return "origin not allowed";
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && allowed.has(url.hostname) ? null : "origin not allowed";
  } catch {
    return "origin not allowed";
  }
}

/** REST + WebSocket API of spec §4. */
export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const { store, harness, now = () => new Date() } = opts;
  const app = Fastify({ logger: opts.logger ?? true });
  await app.register(fastifyWebsocket, {
    // Say goodbye (1001 "going away"), but never let a client that does not answer the close
    // handshake hold shutdown up: cut it off after a short grace.
    preClose(done) {
      const server = this.websocketServer;
      const pending = [...server.clients].map(
        (socket) =>
          new Promise<void>((resolve) => {
            if (socket.readyState === WebSocket.CLOSED) return resolve();
            const timer = setTimeout(() => socket.terminate(), WS_CLOSE_GRACE_MS);
            socket.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
            socket.close(1001, "server shutting down");
          }),
      );
      void Promise.all(pending).then(() => server.close(() => done()));
    },
  });

  const allowedHosts = new Set(LOOPBACK_HOSTS);
  for (const host of opts.allowedHosts ?? []) {
    const name = hostnameOf(host);
    if (name && !WILDCARD_HOSTS.has(name)) allowedHosts.add(name);
  }
  app.addHook("onRequest", async (req, reply) => {
    const reason = rejectReason(req, allowedHosts);
    if (reason) {
      app.log.warn(`refused ${req.method} ${req.url}: ${reason}`);
      return reply.code(403).send({ error: reason });
    }
  });

  const clients = new Set<WebSocket>();
  const send = (socket: WebSocket, data: string) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(data);
  };
  const reply = (socket: WebSocket, message: ServerMessage) =>
    send(socket, JSON.stringify(message));

  // Heartbeat: a client that has not answered the previous ping is gone (sleep, network
  // drop) and is terminated, so broadcasts stop going to dead sockets.
  const alive = new WeakSet<WebSocket>();
  const heartbeat = setInterval(() => {
    for (const socket of clients) {
      if (!alive.has(socket)) {
        socket.terminate();
        continue;
      }
      alive.delete(socket);
      socket.ping();
    }
  }, opts.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();
  app.addHook("onClose", () => clearInterval(heartbeat));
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

  // One check at a time, shared by concurrent requests (a refresh too, while one runs); a
  // failed one is not kept.
  let health: { at: number; check: Promise<Health>; settled: boolean } | undefined;
  app.get<{ Querystring: { refresh?: string } }>("/api/health", (req) => {
    const at = now().getTime();
    const ttl = opts.healthTtlMs ?? HEALTH_TTL_MS;
    if (health && (!health.settled || (req.query.refresh !== "1" && at - health.at < ttl))) {
      return health.check;
    }
    const entry = { at, check: harness.health(), settled: false };
    health = entry;
    entry.check.then(
      () => (entry.settled = true),
      () => {
        if (health === entry) health = undefined;
      },
    );
    return entry.check;
  });

  app.get("/api/sessions", () => store.listSessions());

  app.post("/api/sessions", async (req, reply) => {
    const body = CreateSessionRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.message });
    let contextDir: string | undefined;
    if (body.data.contextDir) {
      const resolved = await resolveContextDir(body.data.contextDir, opts.homeDir ?? homedir());
      if ("error" in resolved) return reply.code(400).send({ error: resolved.error });
      contextDir = resolved.path;
    }
    return reply.code(201).send(
      await store.createSession({
        ...body.data,
        topic: courseTopic(body.data.topic),
        contextDir,
        kind: "course",
      }),
    );
  });

  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    const { id } = req.params;
    const meta = await store.findMeta(id);
    if (!meta) return reply.code(404).send({ error: "unknown session" });
    // One snapshot of the history and the turn lock; then the map, which is written before
    // its skill-map event is stored, so it is at least as new as the history.
    const { events, nextSeq, captured } = await store.readEventSnapshot(id, () =>
      turns.isRunning(id),
    );
    const map = await store.readMap(id);
    return { meta, map, events, nextSeq, turnRunning: captured } satisfies SessionDetail;
  });

  app.delete<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    const { id } = req.params;
    if (!(await store.findMeta(id))) return reply.code(404).send({ error: "unknown session" });
    await turns.delete(id, () => deleteSession(store, id));
    return reply.code(204).send();
  });

  const due = async () => {
    const [review, sessions] = await Promise.all([
      store.readReview(),
      store.listSessions("course"),
    ]);
    return dueQueue(review, sessions, now());
  };

  app.get("/api/review/due", due);

  // Mixed review (spec §4): a `review` session whose first turn drills the soonest-due
  // skills, under namespaced ids that let its skill maps be written back to the courses.
  // One at a time: a review whose turn is still running (e.g. a double-click's first
  // request) is returned instead of starting a duplicate.
  app.post("/api/reviews", (_req, reply) =>
    store.exclusive("reviews", async () => {
      const running = (await store.listSessions("review")).find((s) => turns.isRunning(s.meta.id));
      if (running) return reply.code(200).send(running.meta);
      const items = (await due()).slice(0, MAX_REVIEW_SKILLS);
      if (items.length === 0) return reply.code(409).send({ error: "nothing is due for review" });
      const meta = await store.createSession({ topic: REVIEW_TOPIC, target: 5, kind: "review" });
      const rejected = await turns.answer(meta.id, reviewPrompt(items), { synthetic: true });
      if (rejected) throw new Error(`could not start the review: ${rejected}`);
      return reply.code(201).send(meta);
    }),
  );

  app.get("/api/ws", { websocket: true }, (socket) => {
    clients.add(socket);
    alive.add(socket);
    socket.on("pong", () => alive.add(socket));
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
        // Answer it, so a client waiting on this message is not left hanging.
        app.log.warn(`ws: rejecting invalid client message: ${parsed.error.message}`);
        const sessionId = sessionIdOf(json);
        reply(socket, {
          type: "rejected",
          ...(sessionId ? { sessionId } : {}),
          reason: `invalid message: ${parsed.error.issues[0]?.message ?? "malformed"}`,
        });
        return;
      }
      const msg = parsed.data;
      if (msg.type === "cancel") return turns.cancel(msg.sessionId);
      const reason =
        msg.type === "start"
          ? await turns.start(msg.sessionId)
          : await turns.answer(msg.sessionId, msg.text);
      if (reason) reply(socket, { type: "rejected", sessionId: msg.sessionId, reason });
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

/** The non-blank `sessionId` of a parsed but invalid client message, if it has one. */
function sessionIdOf(json: unknown): string | undefined {
  if (typeof json !== "object" || json === null || !("sessionId" in json)) return undefined;
  const { sessionId } = json;
  return typeof sessionId === "string" && sessionId.trim() ? sessionId : undefined;
}

/** Credential and system folders a contextDir may not be, be inside, or contain. */
const SENSITIVE_HOME_DIRS = [".ssh", ".claude", ".aws", ".gnupg", join(".config", "gcloud")];
const SENSITIVE_SYSTEM_DIRS = ["/etc", "/var"];

const realOrResolved = async (path: string) => {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
};

/** True when `a` and `b` are the same path or one contains the other. */
const overlaps = (a: string, b: string) => {
  const within = (child: string, parent: string) => {
    const rel = relative(parent, child);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  return within(a, b) || within(b, a);
};

/**
 * Expands a leading `~`, resolves symlinks (`realpath`) and checks the result is a directory
 * that neither is, sits inside, nor contains a sensitive folder (so `/`, `~` and their
 * ancestors are refused too).
 */
async function resolveContextDir(
  raw: string,
  home: string,
): Promise<{ path: string } | { error: string }> {
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
  let path: string;
  try {
    path = await realpath(resolve(expanded));
    if (!(await stat(path)).isDirectory()) throw new Error("not a directory");
  } catch {
    return { error: `context folder not found or not a directory: ${raw}` };
  }
  const sensitive = await Promise.all(
    [...SENSITIVE_HOME_DIRS.map((dir) => join(home, dir)), ...SENSITIVE_SYSTEM_DIRS].map(
      realOrResolved,
    ),
  );
  if (sensitive.some((dir) => overlaps(path, dir))) {
    return {
      error: `context folder is or contains a sensitive system or credential folder: ${raw}`,
    };
  }
  return { path };
}
