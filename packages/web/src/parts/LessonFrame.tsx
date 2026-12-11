import type { Lesson } from "@socrates/protocol";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import "./LessonFrame.css";

/** Spec §3: lesson HTML may run inline script and style but load, submit or rebase nothing. */
export const LESSON_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";

const HEIGHT_MESSAGE = "socrates:lesson-height";
const ROOT_ID = "__socrates_root";
const INITIAL_HEIGHT = 160;
const MIN_HEIGHT = 40;
const MAX_HEIGHT = 4000;

/**
 * Reports the lesson content height (the #__socrates_root wrapper plus the body's bottom
 * spacing, so frames shrink as well as grow) and keeps link clicks from navigating the
 * frame, including clicks on text or SVG nodes inside an anchor.
 */
const FRAME_SCRIPT = `(() => {
  const report = () => {
    const root = document.getElementById("${ROOT_ID}");
    if (!root) return;
    const cs = getComputedStyle(document.body);
    const bottom = root.getBoundingClientRect().bottom + scrollY;
    const extra = parseFloat(cs.paddingBottom) + parseFloat(cs.borderBottomWidth) + parseFloat(cs.marginBottom);
    parent.postMessage({ type: "${HEIGHT_MESSAGE}", height: Math.ceil(bottom + (extra || 0)) }, "*");
  };
  const watch = () => {
    const root = document.getElementById("${ROOT_ID}");
    if (root) new ResizeObserver(report).observe(root);
    report();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watch);
  else watch();
  addEventListener("load", report);
  document.addEventListener("click", (e) => {
    const t = e.target;
    const el = t && t.nodeType === 1 ? t : t && t.parentElement;
    if (el && el.closest && el.closest("a")) e.preventDefault();
  });
})();`;

const FRAME_STYLE = `html{color-scheme:light}body{margin:0;padding:14px;font:14px/1.5 system-ui,sans-serif;color:#16181D;overflow-wrap:anywhere}#${ROOT_ID}{display:flow-root}table{border-collapse:collapse}th,td{padding:6px 10px;text-align:left}code,pre{font-family:ui-monospace,monospace}`;

/**
 * Elements removed from the lesson wherever they appear (including inside <template>):
 * <meta> can refresh/navigate or change policy, <base> rebases URLs, and <noscript> is
 * parsed differently with scripting on vs off, which could resurrect stripped markup.
 */
const STRIPPED = "meta, base, noscript";

function strip(root: ParentNode): void {
  for (const tmpl of Array.from(root.querySelectorAll("template"))) strip(tmpl.content);
  for (const el of Array.from(root.querySelectorAll(STRIPPED))) el.remove();
}

function copyAttributes(from: Element, to: Element): void {
  for (const attr of Array.from(from.attributes)) to.setAttribute(attr.name, attr.value);
}

/**
 * The frame's document, assembled with DOM APIs: CSP meta first, then base style, the
 * height script and the lesson's own head styles; the lesson body (fragment or full
 * document) goes into #__socrates_root, and its <html>/<body> attributes are kept so
 * custom themes survive. Output always has exactly one html/head/body.
 */
export function buildSrcdoc(html: string): string {
  const parser = new DOMParser();
  const lesson = parser.parseFromString(html, "text/html");
  strip(lesson);

  const frame = parser.parseFromString(
    `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="${ROOT_ID}"></div></body></html>`,
    "text/html",
  );
  const csp = frame.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", LESSON_CSP);
  const style = frame.createElement("style");
  style.textContent = FRAME_STYLE;
  const script = frame.createElement("script");
  script.textContent = FRAME_SCRIPT;
  frame.head.append(csp, style, script);

  copyAttributes(lesson.documentElement, frame.documentElement);
  copyAttributes(lesson.body, frame.body);

  // Styles belong in the head; anything else the parser hoisted there (e.g. a leading
  // <script> in a fragment) runs at the top of the content, where <body> already exists.
  const root = frame.getElementById(ROOT_ID)!;
  for (const node of Array.from(lesson.head.childNodes)) {
    const name = node.nodeName.toLowerCase();
    if (name === "style") frame.head.append(frame.importNode(node, true));
    else if (name !== "title") root.append(frame.importNode(node, true));
  }
  for (const node of Array.from(lesson.body.childNodes)) root.append(frame.importNode(node, true));

  return `<!doctype html>${frame.documentElement.outerHTML}`;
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
  const [height, setHeight] = useState(INITIAL_HEIGHT);

  // A new lesson starts from the default height until its frame reports its own.
  useEffect(() => setHeight(INITIAL_HEIGHT), [lesson.html]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const own = ref.current?.contentWindow;
      if (!own || event.source !== own || !isHeightMessage(event.data)) return;
      setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(event.data.height))));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const srcdoc = useMemo(() => buildSrcdoc(lesson.html), [lesson.html]);

  return (
    <figure class="lesson" data-scroll-anchor="tutor">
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
        srcdoc={srcdoc}
        style={{ height: `${height}px` }}
      />
    </figure>
  );
}
