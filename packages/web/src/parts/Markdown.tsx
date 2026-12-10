import { useMemo } from "preact/hooks";
import { renderMarkdown } from "../lib/markdown.js";

/** Renders tutor markdown (sanitized). `inline` keeps it to a single run of text. */
export function Markdown({
  text,
  inline,
  class: cls,
}: {
  text: string;
  inline?: boolean;
  class?: string;
}) {
  const html = useMemo(() => renderMarkdown(text, inline), [text, inline]);
  const Tag = inline ? "span" : "div";
  return <Tag class={cls ? `md ${cls}` : "md"} dangerouslySetInnerHTML={{ __html: html }} />;
}
