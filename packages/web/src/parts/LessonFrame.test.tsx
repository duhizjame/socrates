import { act, render } from "@testing-library/preact";
import { describe, expect, it } from "vitest";
import { buildSrcdoc, LESSON_CSP, LessonFrame } from "./LessonFrame.js";

const lesson = { title: "Frames", html: "<table><tbody><tr><td>1</td></tr></tbody></table>" };

function frame() {
  render(<LessonFrame lesson={lesson} />);
  return document.querySelector("iframe")!;
}

function post(source: MessageEventSource | null, data: unknown) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  });
}

describe("buildSrcdoc", () => {
  it("starts with the CSP meta blocking network loads, form actions, and base-uri", () => {
    const doc = buildSrcdoc(lesson.html);
    expect(LESSON_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'",
    );
    const meta = `<meta http-equiv="Content-Security-Policy" content="${LESSON_CSP}">`;
    expect(doc).toContain(meta);
    expect(doc.indexOf(meta)).toBeLessThan(doc.indexOf("<table>"));
    expect(doc).toContain(lesson.html);
  });

  it("injects the #__socrates_root height reporter", () => {
    const doc = buildSrcdoc("<p>x</p>");
    expect(doc).toMatch(/parent\.postMessage\(/);
    expect(doc).toContain('id="__socrates_root"');
    expect(doc).toContain('getElementById("__socrates_root")');
  });

  it("strips all lesson <meta> and <base> nodes via DOM parsing, including attribute-> bypasses", () => {
    const doc = buildSrcdoc(
      [
        '<meta title="a>b" http-equiv="refresh" content="0;url=https://evil.example">',
        '<meta name="referrer" content="unsafe-url">',
        '<base title="x>y" href="https://evil.example/">',
        '<template><meta http-equiv="refresh" content="0;url=https://evil.example"></template>',
        "<p>ok</p>",
      ].join(""),
    );
    const parsed = new DOMParser().parseFromString(doc, "text/html");
    const metas = Array.from(parsed.querySelectorAll("meta"));
    expect(metas).toHaveLength(2);
    expect(metas[0]?.getAttribute("charset")).toBe("utf-8");
    expect(metas[1]?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(metas[1]?.getAttribute("content")).toBe(LESSON_CSP);
    expect(parsed.querySelectorAll("base")).toHaveLength(0);
    const tmpl = parsed.querySelector("template");
    expect(tmpl?.content.querySelectorAll("meta, base")).toHaveLength(0);
    expect(doc).not.toContain("evil.example");
    expect(parsed.getElementById("__socrates_root")?.innerHTML).toContain("<p>ok</p>");
  });

  it("flattens full <!DOCTYPE html> documents into one html/head/body and preserves custom themes", () => {
    const full = `<!DOCTYPE html>
      <html lang="en" data-theme="dark">
        <head>
          <meta charset="UTF-8">
          <style>:root { --bg: #0f172a; } body { background: var(--bg); color: #e2e8f0; }</style>
        </head>
        <body class="dark-lesson" style="background:#0f172a">
          <div class="card">Dark theme card</div>
        </body>
      </html>`;
    const doc = buildSrcdoc(full);
    expect(doc.match(/<html\b/gi)).toHaveLength(1);
    expect(doc.match(/<head\b/gi)).toHaveLength(1);
    expect(doc.match(/<body\b/gi)).toHaveLength(1);

    const parsed = new DOMParser().parseFromString(doc, "text/html");
    expect(parsed.documentElement.getAttribute("lang")).toBe("en");
    expect(parsed.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(parsed.body.getAttribute("class")).toBe("dark-lesson");
    expect(parsed.body.getAttribute("style")).toContain("#0f172a");

    const styles = Array.from(parsed.head.querySelectorAll("style"));
    expect(styles.length).toBeGreaterThanOrEqual(2);
    expect(styles[0]?.textContent).toContain("color-scheme:light");
    expect(styles[1]?.textContent).toContain("--bg: #0f172a");

    const root = parsed.getElementById("__socrates_root");
    expect(root?.querySelector(".card")?.textContent).toBe("Dark theme card");
  });

  it("prevents anchor navigation even when clicking text or SVG child targets", () => {
    const doc = buildSrcdoc(
      '<a id="lnk" href="https://evil.example">plain text<svg><path id="svg-path" d="M0 0"/></svg></a>',
    );
    const parsed = new DOMParser().parseFromString(doc, "text/html");
    const scriptCode = parsed.head.querySelector("script")?.textContent ?? "";
    expect(scriptCode).toBeTruthy();

    // Execute the frame click handler wiring against a sandboxed document instance
    const listeners: Array<(e: Event) => void> = [];
    const fakeDoc = {
      readyState: "loading",
      body: parsed.body,
      documentElement: parsed.documentElement,
      getElementById: (id: string) => parsed.getElementById(id),
      addEventListener: (type: string, fn: (e: Event) => void) => {
        if (type === "click") listeners.push(fn);
      },
    };
    new Function("document", "addEventListener", "ResizeObserver", "parent", "Element", scriptCode)(
      fakeDoc,
      () => {},
      class {
        observe() {}
      },
      { postMessage() {} },
      Element,
    );
    expect(listeners).toHaveLength(1);

    const anchor = parsed.getElementById("lnk")!;
    const textNode = anchor.firstChild!;
    const svgPath = parsed.getElementById("svg-path")!;

    for (const target of [anchor, textNode, svgPath]) {
      const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "target", { value: target });
      listeners[0]!(ev);
      expect(ev.defaultPrevented).toBe(true);
    }
  });
});

describe("LessonFrame", () => {
  it("sandboxes the frame with scripts only, never same-origin", () => {
    const iframe = frame();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe.getAttribute("srcdoc")).toContain(LESSON_CSP);
    expect(iframe.getAttribute("title")).toBe("Frames");
  });

  it("resizes on height messages from its own frame only, growing and shrinking", () => {
    const iframe = frame();
    const initial = iframe.style.height;
    post(window, { type: "socrates:lesson-height", height: 999 });
    post(null, { type: "socrates:lesson-height", height: 999 });
    expect(iframe.style.height).toBe(initial);

    const own = iframe.contentWindow;
    expect(own).toBeTruthy();
    post(own, { type: "something-else", height: 999 });
    post(own, { type: "socrates:lesson-height", height: "999" });
    expect(iframe.style.height).toBe(initial);

    post(own, { type: "socrates:lesson-height", height: 800 });
    expect(iframe.style.height).toBe("800px");

    post(own, { type: "socrates:lesson-height", height: 200 });
    expect(iframe.style.height).toBe("200px");
  });

  it("resets iframe height when lesson.html changes", () => {
    const { rerender } = render(<LessonFrame lesson={lesson} />);
    const iframe = document.querySelector("iframe")!;
    post(iframe.contentWindow, { type: "socrates:lesson-height", height: 750 });
    expect(iframe.style.height).toBe("750px");

    act(() => {
      rerender(<LessonFrame lesson={{ title: "Next", html: "<p>short</p>" }} />);
    });
    expect(iframe.style.height).toBe("160px");
  });

  it("clamps absurd heights", () => {
    const iframe = frame();
    post(iframe.contentWindow, { type: "socrates:lesson-height", height: 10_000_000 });
    expect(parseInt(iframe.style.height)).toBeLessThanOrEqual(4000);
  });
});
