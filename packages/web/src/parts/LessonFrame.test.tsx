import { act, render } from "@testing-library/preact";
import { describe, expect, it } from "vitest";
import { buildSrcdoc, LESSON_CSP, LessonFrame } from "./LessonFrame.js";

const lesson = { title: "Frames", html: "<table><tr><td>1</td></tr></table>" };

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
  it("starts with the CSP meta that blocks every network load", () => {
    const doc = buildSrcdoc(lesson.html);
    expect(LESSON_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:",
    );
    const meta = `<meta http-equiv="Content-Security-Policy" content="${LESSON_CSP}">`;
    expect(doc).toContain(meta);
    expect(doc.indexOf(meta)).toBeLessThan(doc.indexOf("<table>"));
    expect(doc).toContain(lesson.html);
  });

  it("injects the height reporter", () => {
    expect(buildSrcdoc("<p>x</p>")).toMatch(/parent\.postMessage\(/);
  });

  it("drops meta refresh, base and CSP overrides from the lesson html", () => {
    const doc = buildSrcdoc(
      '<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://x/"><p>ok</p>',
    );
    expect(doc).not.toContain("evil.example");
    expect(doc).not.toContain("<base");
    expect(doc).toContain("<p>ok</p>");
    expect(doc.match(/http-equiv/g)).toHaveLength(1);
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

  it("resizes on height messages from its own frame only", () => {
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

    post(own, { type: "socrates:lesson-height", height: 321 });
    expect(iframe.style.height).toBe("321px");
  });

  it("clamps absurd heights", () => {
    const iframe = frame();
    post(iframe.contentWindow, { type: "socrates:lesson-height", height: 10_000_000 });
    expect(parseInt(iframe.style.height)).toBeLessThanOrEqual(4000);
  });
});
