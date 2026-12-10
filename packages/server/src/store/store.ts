import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ReviewState,
  SessionMeta,
  SkillMap,
  TutorEvent,
  type SessionSummary,
  type StoredEvent,
} from "@socrates/protocol";
import type { z } from "zod";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `id` has the form of a session id (a v4-style UUID). */
export const isSessionId = (id: string): boolean => UUID.test(id);

export type NewSession = Pick<SessionMeta, "topic" | "target" | "kind" | "contextDir">;

/**
 * Session and review files under the data dir (spec §3 "store"):
 *
 *   sessions/<id>/meta.json · events.jsonl · map.json,  review.json,  work/<id>/
 *
 * events.jsonl is append-only; JSON documents are replaced via temp file + rename.
 * Writes to the same file are queued so concurrent callers keep their order.
 */
export class Store {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    readonly dataDir: string,
    private readonly log: (message: string) => void = console.warn,
  ) {}

  workDir(id: string): string {
    return join(this.dataDir, "work", checkId(id));
  }

  private sessionDir(id: string): string {
    return join(this.dataDir, "sessions", checkId(id));
  }

  async createSession(input: NewSession): Promise<SessionMeta> {
    const now = new Date().toISOString();
    const meta: SessionMeta = {
      id: randomUUID(),
      ...input,
      createdAt: now,
      lastActiveAt: now,
      status: "active",
    };
    const dir = this.sessionDir(meta.id);
    await mkdir(dir, { recursive: true });
    await mkdir(this.workDir(meta.id), { recursive: true });
    await writeFile(join(dir, "events.jsonl"), "");
    await this.writeJson(join(dir, "meta.json"), meta);
    return meta;
  }

  async getMeta(id: string): Promise<SessionMeta | null> {
    return this.readJson(join(this.sessionDir(id), "meta.json"), SessionMeta);
  }

  /** Like `getMeta`, but a malformed id names no session instead of throwing. */
  findMeta(id: string): Promise<SessionMeta | null> {
    return UUID.test(id) ? this.getMeta(id) : Promise.resolve(null);
  }

  updateMeta(id: string, patch: Partial<Omit<SessionMeta, "id">>): Promise<SessionMeta> {
    return this.updateJson(join(this.sessionDir(id), "meta.json"), SessionMeta, (meta) => {
      if (!meta) throw new Error(`unknown session ${id}`);
      return { ...meta, ...patch };
    });
  }

  async listSessions(): Promise<SessionSummary[]> {
    let ids: string[];
    try {
      ids = (await readdir(join(this.dataDir, "sessions"))).filter((id) => UUID.test(id));
    } catch {
      return [];
    }
    const sessions = await Promise.all(
      ids.map(async (id) => {
        const [meta, map] = await Promise.all([this.getMeta(id), this.readMap(id)]);
        return meta && { meta, map };
      }),
    );
    return sessions
      .filter((s): s is SessionSummary => s !== null)
      .sort((a, b) => b.meta.lastActiveAt.localeCompare(a.meta.lastActiveAt));
  }

  appendEvent(id: string, event: StoredEvent): Promise<void> {
    const path = join(this.sessionDir(id), "events.jsonl");
    return this.queued(path, () => appendFile(path, JSON.stringify(event) + "\n"));
  }

  /** All stored events; corrupt or invalid lines are skipped and logged. */
  async readEvents(id: string): Promise<StoredEvent[]> {
    const text = await readFile(join(this.sessionDir(id), "events.jsonl"), "utf8");
    const events: StoredEvent[] = [];
    for (const [index, line] of text.split("\n").entries()) {
      if (!line) continue;
      const event = parseStoredEvent(line);
      if (event) events.push(event);
      else this.log(`store: skipping corrupt event line ${index + 1} in session ${id}`);
    }
    return events;
  }

  readMap(id: string): Promise<SkillMap | null> {
    return this.readJson(join(this.sessionDir(id), "map.json"), SkillMap);
  }

  writeMap(id: string, map: SkillMap): Promise<void> {
    return this.writeJson(join(this.sessionDir(id), "map.json"), map);
  }

  /**
   * Read-modify-write of map.json, serialised against other writes to it; resolves to the
   * new map, or null (nothing written) when the session has no map.
   */
  updateMap(id: string, update: (map: SkillMap) => SkillMap): Promise<SkillMap | null> {
    const path = join(this.sessionDir(id), "map.json");
    return this.queued(path, async () => {
      const map = await this.readJson(path, SkillMap);
      if (!map) return null;
      const next = update(map);
      await writeAtomic(path, next);
      return next;
    });
  }

  async readReview(): Promise<ReviewState> {
    return (await this.readJson(this.reviewPath, ReviewState)) ?? {};
  }

  /** Read-modify-write of review.json, serialised against other updates. */
  updateReview(update: (state: ReviewState) => ReviewState): Promise<ReviewState> {
    return this.updateJson(this.reviewPath, ReviewState, (state) => update(state ?? {}));
  }

  private get reviewPath(): string {
    return join(this.dataDir, "review.json");
  }

  private writeJson(path: string, value: unknown): Promise<void> {
    return this.queued(path, () => writeAtomic(path, value));
  }

  /** Queued read-modify-write of one JSON document. */
  private updateJson<T>(path: string, schema: z.ZodType<T>, update: (value: T | null) => T) {
    return this.queued(path, async () => {
      const next = update(await this.readJson(path, schema));
      await writeAtomic(path, next);
      return next;
    });
  }

  private async readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    const parsed = schema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      this.log(`store: ignoring invalid ${path}: ${parsed.error.message}`);
      return null;
    }
    return parsed.data;
  }

  /** Runs `task` after every earlier task queued for the same key. */
  private queued<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.catch(() => {});
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return next;
  }
}

function parseStoredEvent(line: string): StoredEvent | null {
  try {
    const parsed = TutorEvent.safeParse(JSON.parse(line));
    return parsed.success && parsed.data.type !== "text-delta" ? parsed.data : null;
  } catch {
    return null;
  }
}

function checkId(id: string): string {
  if (!UUID.test(id)) throw new Error(`invalid session id: ${id}`);
  return id;
}

async function writeAtomic(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n");
  await rename(tmp, path);
}
