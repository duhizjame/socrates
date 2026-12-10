import type { Health } from "@socrates/protocol";
import { useEffect, useState } from "preact/hooks";
import { useServices } from "./services.js";

/** `GET /api/health` once per mount; null while loading. */
export function useHealth(): Health | null {
  const { api } = useServices();
  const [health, setHealth] = useState<Health | null>(null);
  useEffect(() => {
    let live = true;
    api.health().then(
      (h) => live && setHealth(h),
      (err: unknown) =>
        live && setHealth({ ok: false, message: `Server unreachable: ${String(err)}` }),
    );
    return () => {
      live = false;
    };
  }, [api]);
  return health;
}
