import type { Health } from "@socrates/protocol";

/** "<harness> · local CLI" health dot for the header. */
export function StatusBadge({ health }: { health: Health | null }) {
  if (!health) return null;
  const name = health.harness ?? "claude";
  const label = health.ok
    ? `${name}${health.version ? ` ${health.version}` : ""} · local CLI`
    : `${name} unavailable`;
  return (
    <span class={health.ok ? "status" : "status is-down"} title={health.message}>
      <span class="status-dot" aria-hidden="true" />
      {label}
    </span>
  );
}
