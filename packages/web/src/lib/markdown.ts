import DOMPurify from "dompurify";
import { Marked } from "marked";

const marked = new Marked({ gfm: true, breaks: false, async: false });

/** Tutor markdown → sanitized HTML (no scripts, handlers or embedded frames). */
export function renderMarkdown(text: string, inline = false): string {
  const html = inline ? marked.parseInline(text) : marked.parse(text);
  return DOMPurify.sanitize(html as string, {
    FORBID_TAGS: ["style", "iframe", "form", "input", "img"],
  });
}
