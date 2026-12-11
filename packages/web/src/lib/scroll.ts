import { useEffect, useLayoutEffect, useRef } from "preact/hooks";

const NEAR_BOTTOM_PX = 160;
/** Space left above new content when the page stops at its top. */
const ANCHOR_MARGIN_PX = 24;
/** Views whose scroll position is remembered; the least recently scrolled go first. */
export const MAX_SAVED_POSITIONS = 50;

/**
 * Marks elements the page may stop at as they arrive: `tutor` output (cells, messages,
 * lessons) or a `learner` answer, after which the next tutor output is a fresh start.
 */
export const ANCHOR_ATTR = "data-scroll-anchor";

/** Last scroll position per view key (`<sessionId>:<view>`), kept across view switches. */
const positions = new Map<string, number>();

/** Saves a view's position, keeping the map at `max` entries (oldest scroll dropped). */
export function rememberPosition(
  saved: Map<string, number>,
  key: string,
  top: number,
  max = MAX_SAVED_POSITIONS,
): void {
  saved.delete(key);
  saved.set(key, top);
  while (saved.size > max) saved.delete(saved.keys().next().value!);
}

/**
 * Where to scroll while following new content: the bottom, unless that would carry the
 * top of the content that arrived (`anchorTop`) out of view, then that top. Never up.
 */
export function followTop(current: number, maxScroll: number, anchorTop: number | null): number {
  if (anchorTop === null) return maxScroll;
  return Math.max(current, Math.min(anchorTop, maxScroll));
}

/**
 * Picks the element to keep in view among `found` (document order), marking all `seen`:
 * the current anchor stays while the tutor's output goes on; a new learner answer starts
 * over, at the first tutor element after it.
 */
export function nextAnchor(
  found: readonly Element[],
  seen: WeakSet<Element>,
  anchor: Element | null,
): { anchor: Element | null; answered: boolean } {
  let answered = false;
  for (const el of found) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (el.getAttribute(ANCHOR_ATTR) === "learner") {
      answered = true;
      anchor = null;
    } else if (!anchor) anchor = el;
  }
  return { anchor, answered };
}

function scroller(): Element {
  return document.scrollingElement ?? document.documentElement;
}

function nearBottom(): boolean {
  const el = scroller();
  return el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
}

function anchors(): Element[] {
  return [...document.querySelectorAll(`[${ANCHOR_ATTR}]`)];
}

/** Keys that scroll the page: the reader taking over from the follow. */
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "]);

/**
 * Window scroll for one view: restores where the reader left this view (else starts at
 * the bottom, the latest content), then follows new content as `deps` change unless the
 * reader has scrolled up. Following stops at the top of the tutor's new output, so a
 * tall lesson is read from its start instead of being scrolled past.
 */
export function useViewScroll(key: string, deps: unknown[]): void {
  const pinned = useRef(true);
  const anchor = useRef<Element | null>(null);
  const seen = useRef(new WeakSet<Element>());

  const follow = () => {
    const el = scroller();
    const maxScroll = el.scrollHeight - el.clientHeight;
    const target = anchor.current?.isConnected ? anchor.current : null;
    const anchorTop = target
      ? target.getBoundingClientRect().top + window.scrollY - ANCHOR_MARGIN_PX
      : null;
    const top = followTop(window.scrollY, maxScroll, anchorTop);
    if (top !== window.scrollY) window.scrollTo({ top });
  };

  useLayoutEffect(() => {
    seen.current = new WeakSet(anchors());
    anchor.current = null;
    const saved = positions.get(key);
    if (saved === undefined) window.scrollTo({ top: scroller().scrollHeight });
    else window.scrollTo({ top: saved });
    pinned.current = nearBottom();

    const onScroll = () => {
      rememberPosition(positions, key, window.scrollY);
      pinned.current = nearBottom();
    };
    // The reader scrolling by hand: stop holding the last anchor in view.
    const takeOver = () => void (anchor.current = null);
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (SCROLL_KEYS.has(e.key) && !t?.closest("textarea, input, [contenteditable]")) takeOver();
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("wheel", takeOver, { passive: true });
    window.addEventListener("touchmove", takeOver, { passive: true });
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("wheel", takeOver);
      window.removeEventListener("touchmove", takeOver);
      window.removeEventListener("keydown", onKey);
    };
  }, [key]);

  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    // A streamed block that has since completed is gone: its replacement takes over.
    const current = anchor.current?.isConnected ? anchor.current : null;
    const next = nextAnchor(anchors(), seen.current, current);
    anchor.current = next.anchor;
    // The learner just answered: show it and what follows, wherever they had scrolled.
    if (next.answered) pinned.current = true;
    if (pinned.current) follow();
  }, deps);

  // Lessons and fonts load after layout; keep following while the page grows.
  useEffect(() => {
    const observer = new ResizeObserver(() => pinned.current && follow());
    observer.observe(document.body);
    return () => observer.disconnect();
  }, []);
}
