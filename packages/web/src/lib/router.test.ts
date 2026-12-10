import { describe, expect, it } from "vitest";
import { parseRoute, sessionHref } from "./router.js";

describe("parseRoute", () => {
  it("maps / to the library", () => {
    expect(parseRoute("/", "")).toEqual({ name: "library" });
  });

  it("maps /s/:id to the notebook view by default", () => {
    expect(parseRoute("/s/abc-1", "")).toEqual({ name: "session", id: "abc-1", view: "notebook" });
  });

  it("maps ?view=chat to the chat view", () => {
    expect(parseRoute("/s/abc", "?view=chat")).toEqual({
      name: "session",
      id: "abc",
      view: "chat",
    });
  });

  it("decodes the id and ignores a trailing slash", () => {
    expect(parseRoute("/s/a%20b/", "")).toEqual({ name: "session", id: "a b", view: "notebook" });
  });

  it("falls back to not-found for anything else", () => {
    expect(parseRoute("/nope", "")).toEqual({ name: "not-found" });
    expect(parseRoute("/s/", "")).toEqual({ name: "not-found" });
  });
});

describe("sessionHref", () => {
  it("builds notebook and chat links", () => {
    expect(sessionHref("a b")).toBe("/s/a%20b");
    expect(sessionHref("x", "chat")).toBe("/s/x?view=chat");
  });
});
