import { useEffect, useState } from "preact/hooks";

export type SessionView = "notebook" | "chat";

export type Route =
  { name: "library" } | { name: "session"; id: string; view: SessionView } | { name: "not-found" };

/** `/` → Library, `/s/:id` → Notebook, `/s/:id?view=chat` → Chat. */
export function parseRoute(pathname: string, search: string): Route {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return { name: "library" };
  const match = /^\/s\/([^/]+)$/.exec(path);
  if (!match?.[1]) return { name: "not-found" };
  const view = new URLSearchParams(search).get("view") === "chat" ? "chat" : "notebook";
  return { name: "session", id: decodeURIComponent(match[1]), view };
}

export function sessionHref(id: string, view: SessionView = "notebook"): string {
  const path = `/s/${encodeURIComponent(id)}`;
  return view === "chat" ? `${path}?view=chat` : path;
}

const NAVIGATE = "socrates:navigate";

/** Client-side navigation: pushes `href` and re-renders the routed view. */
export function navigate(href: string, opts: { replace?: boolean } = {}): void {
  if (opts.replace) history.replaceState(null, "", href);
  else history.pushState(null, "", href);
  window.dispatchEvent(new Event(NAVIGATE));
}

/** The current route, updated on `navigate` and on back/forward. */
export function useRoute(): Route {
  const read = () => parseRoute(location.pathname, location.search);
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const update = () => setRoute(read());
    window.addEventListener("popstate", update);
    window.addEventListener(NAVIGATE, update);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener(NAVIGATE, update);
    };
  }, []);
  return route;
}

/** onClick for an `<a href>`: navigates in-app on a plain left click, else lets the browser act. */
export function linkClick(event: MouseEvent): void {
  const a = event.currentTarget as HTMLAnchorElement;
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  event.preventDefault();
  navigate(a.getAttribute("href") ?? "/");
}
