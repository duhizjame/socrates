import { useEffect, useLayoutEffect, useRef } from "preact/hooks";

const NEAR_BOTTOM_PX = 160;

function nearBottom(): boolean {
  const el = document.scrollingElement ?? document.documentElement;
  return el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
}

/** Keeps the page pinned to the bottom as `deps` change, unless the reader scrolled up. */
export function useStickToBottom(deps: unknown[]): void {
  const pinned = useRef(true);
  useEffect(() => {
    const onScroll = () => (pinned.current = nearBottom());
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  useLayoutEffect(() => {
    if (pinned.current) window.scrollTo({ top: document.documentElement.scrollHeight });
  }, deps);
}
