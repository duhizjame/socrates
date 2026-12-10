import type { Health } from "@socrates/protocol";

/** "claude · local CLI" health dot for the header. */
export function StatusBadge({ health }: { health: Health | null }) {
  if (!health) return null;
  const label = health.ok
    ? `claude${health.version ? ` ${health.version}` : ""} · local CLI`
    : "claude unavailable";
  return (
    <span class={health.ok ? "status" : "status is-down"} title={health.message}>
      <span class="status-dot" aria-hidden="true" />
      {label}
    </span>
  );
}
