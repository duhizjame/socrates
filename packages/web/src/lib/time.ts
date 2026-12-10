const DAY = 24 * 60 * 60 * 1000;

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** When a review is due, in days relative to `now`: Overdue, Today, Tomorrow, In N days. */
export function dueLabel(dueAt: string, now: Date = new Date()): { text: string; urgent: boolean } {
  const due = new Date(dueAt);
  if (due.getTime() < now.getTime() && startOfDay(due) < startOfDay(now)) {
    return { text: "Overdue", urgent: true };
  }
  const days = Math.round((startOfDay(due) - startOfDay(now)) / DAY);
  if (days <= 0) return { text: "Today", urgent: true };
  if (days === 1) return { text: "Tomorrow", urgent: false };
  return { text: `In ${days} days`, urgent: false };
}

/** "today", "yesterday", "3 days ago" for when a course was last studied. */
export function agoLabel(at: string, now: Date = new Date()): string {
  const days = Math.round((startOfDay(now) - startOfDay(new Date(at))) / DAY);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}
