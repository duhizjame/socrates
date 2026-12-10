import type { ComponentChildren } from "preact";
import { linkClick } from "../lib/router.js";

export function Logo() {
  return (
    <svg
      width="26"
      height="26"
      viewBox="0 0 26 26"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      aria-hidden="true"
      style={{ color: "var(--accent)" }}
    >
      <circle cx="13" cy="13" r="11" />
      <path d="M10 10a3 3 0 1 1 4 2.8c-.7.3-1 .8-1 1.5V15" />
      <circle cx="13" cy="18.5" r=".6" fill="currentColor" />
    </svg>
  );
}

/** Top bar shared by every view: brand link home, then the view's own items. */
export function AppHeader({ children }: { children?: ComponentChildren }) {
  return (
    <header class="app-header">
      <a class="brand" href="/" onClick={linkClick}>
        <Logo />
        Socrates
      </a>
      {children}
    </header>
  );
}
