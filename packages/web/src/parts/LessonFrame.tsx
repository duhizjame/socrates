import type { Lesson } from "@socrates/protocol";
import { useEffect, useRef, useState } from "preact/hooks";
import "./LessonFrame.css";

/** Spec §3: lesson HTML may run inline script and style but load nothing. */
export const LESSON_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:";

const HEIGHT_MESSAGE = "socrates:lesson-height";
const MIN_HEIGHT = 40;
const MAX_HEIGHT = 4000;

/** Reports the document height to the parent; keeps link clicks from navigating the frame. */
const FRAME_SCRIPT = `(() => {
  const report = () => parent.postMessage({ type: "${HEIGHT_MESSAGE}", height: Math.ceil(document.documentElement.scrollHeight) }, "*");
  addEventListener("load", report);
  new ResizeObserver(report).observe(document.documentElement);
  document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("a[href]")) e.preventDefault(); });
})();`;

const FRAME_STYLE = `html{color-scheme:light}body{margin:0;padding:14px;font:14px/1.5 system-ui,sans-serif;color:#16181D;overflow-wrap:anywhere}table{border-collapse:collapse}th,td{padding:6px 10px;text-align:left}code,pre{font-family:ui-monospace,monospace}`;

/** Elements in the lesson that could navigate the frame, rebase URLs or relax the CSP. */
const UNSAFE_HEAD_TAGS = /<meta\b[^>]*\bhttp-equiv\b[^>]*>|<base\b[^>]*>/gi;

/** The frame's document: CSP meta first, then base style, the height script and the lesson. */
export function buildSrcdoc(html: string): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${LESSON_CSP}">`,
    `<style>${FRAME_STYLE}</style>`,
    `<script>${FRAME_SCRIPT}</script>`,
    "</head><body>",
    html.replace(UNSAFE_HEAD_TAGS, ""),
    "</body></html>",
  ].join("");
}

function isHeightMessage(data: unknown): data is { type: string; height: number } {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { type?: unknown }).type === HEIGHT_MESSAGE &&
    typeof (data as { height?: unknown }).height === "number" &&
    Number.isFinite((data as { height: number }).height)
  );
}

/**
 * A tutor lesson in a sandboxed iframe (scripts, no same-origin, no network). The only
 * channel back is the height message, accepted only from this frame's own window.
 */
export function LessonFrame({ lesson }: { lesson: Lesson }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(160);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const own = ref.current?.contentWindow;
      if (!own || event.source !== own || !isHeightMessage(event.data)) return;
      setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(event.data.height))));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <figure class="lesson">
      <figcaption class="lesson-head">
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          aria-hidden="true"
        >
          <rect x="1.5" y="2" width="11" height="10" rx="1.5" />
          <path d="M1.5 5.5h11M5.5 5.5v6.5" />
        </svg>
        <span class="lesson-title">{lesson.title}</span>
        <span class="lesson-kind">HTML lesson · rendered by the tutor</span>
      </figcaption>
      <iframe
        ref={ref}
        class="lesson-frame"
        title={lesson.title}
        sandbox="allow-scripts"
        referrerpolicy="no-referrer"
        srcdoc={buildSrcdoc(lesson.html)}
        style={{ height: `${height}px` }}
      />
    </figure>
  );
}
