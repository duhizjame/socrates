import { useEffect, useLayoutEffect, useRef } from "preact/hooks";

const NEAR_BOTTOM_PX = 160;

/** Last scroll position per view key (`<sessionId>:<view>`), kept across view switches. */
const positions = new Map<string, number>();

function nearBottom(): boolean {
  const el = document.scrollingElement ?? document.documentElement;
  return el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
}

function scrollToBottom() {
  window.scrollTo({ top: document.documentElement.scrollHeight });
}

/**
 * Window scroll for one view: restores where the reader left this view (else starts at
 * the bottom, the latest content), then keeps the page pinned to the bottom as `deps`
 * change unless the reader has scrolled up.
 */
export function useViewScroll(key: string, deps: unknown[]): void {
  const pinned = useRef(true);

  useLayoutEffect(() => {
    const saved = positions.get(key);
    if (saved === undefined) scrollToBottom();
    else window.scrollTo({ top: saved });
    pinned.current = nearBottom();

    const onScroll = () => {
      positions.set(key, window.scrollY);
      pinned.current = nearBottom();
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [key]);

  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (pinned.current) scrollToBottom();
  }, deps);

  // Lessons and fonts load after layout; stay pinned while the page grows.
  useEffect(() => {
    const observer = new ResizeObserver(() => pinned.current && scrollToBottom());
    observer.observe(document.body);
    return () => observer.disconnect();
  }, []);
}
