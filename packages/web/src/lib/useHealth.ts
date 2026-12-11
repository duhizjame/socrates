import type { Health } from "@socrates/protocol";
import { useEffect, useState } from "preact/hooks";
import type { Api } from "./api.js";
import { useServices } from "./services.js";

/** How long one answer serves every view (the server caches its check as long). */
const TTL_MS = 30_000;

interface Shared {
  at: number;
  request: Promise<Health>;
  /** The answer once it has arrived; until then, the previous answer, if any. */
  value?: Health;
}

/** One health check per API client, shared by every view that mounts within the TTL. */
const shared = new WeakMap<Api, Shared>();

function check(api: Api): Shared {
  const known = shared.get(api);
  if (known && Date.now() - known.at < TTL_MS) return known;
  const entry: Shared = {
    at: Date.now(),
    value: known?.value,
    request: api.health().then(
      (health) => (entry.value = health),
      (err: unknown): Health => {
        shared.delete(api); // ask again next time
        return { ok: false, message: `Server unreachable: ${String(err)}` };
      },
    ),
  };
  shared.set(api, entry);
  return entry;
}

/**
 * `GET /api/health`, shared across views and route changes for 30 s, so navigating does
 * not re-run the CLI checks; null while the first answer loads.
 */
export function useHealth(): Health | null {
  const { api } = useServices();
  const [health, setHealth] = useState<Health | null>(() => check(api).value ?? null);
  useEffect(() => {
    let live = true;
    void check(api).request.then((h) => live && setHealth(h));
    return () => {
      live = false;
    };
  }, [api]);
  return health;
}
