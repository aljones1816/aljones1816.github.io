import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compile, href, matchRoute, Router, type Match } from "../src/router.ts";
import { ROUTES } from "../src/app.ts";

describe("matchRoute", () => {
  const routes = [
    { name: "home", path: "/" },
    { name: "doc", path: "/doc/:id" },
    { name: "docMode", path: "/doc/:id/:mode" },
    { name: "files", path: "/files/*" },
  ] as const;

  it("matches static and parameterised paths", () => {
    expect(matchRoute(routes, "/")?.name).toBe("home");
    expect(matchRoute(routes, "/doc/abc")).toMatchObject({ name: "doc", params: { id: "abc" } });
    expect(matchRoute(routes, "/doc/abc/source")).toMatchObject({ name: "docMode", params: { id: "abc", mode: "source" } });
  });

  it("tolerates a trailing slash and repeated slashes", () => {
    expect(matchRoute(routes, "/doc/abc/")?.name).toBe("doc");
    expect(matchRoute(routes, "/doc//abc")?.params.id).toBe("abc");
  });

  it("decodes params and keeps the query", () => {
    const m = matchRoute(routes, "/doc/a%20b?width=mobile&x=1");
    expect(m?.params.id).toBe("a b");
    expect(m?.query.get("width")).toBe("mobile");
    expect(m?.path).toBe("/doc/a%20b?width=mobile&x=1");
  });

  it("captures the rest of the path for /*", () => {
    expect(matchRoute(routes, "/files/a/b/c.svg")?.params.rest).toBe("a/b/c.svg");
    expect(matchRoute(routes, "/files")?.params.rest).toBeUndefined();
  });

  it("returns null when nothing matches, and does not match prefixes", () => {
    expect(matchRoute(routes, "/nope")).toBeNull();
    expect(matchRoute(routes, "/doc")).toBeNull();
    expect(matchRoute(routes, "/doc/a/b/c")).toBeNull();
  });

  it("escapes regex characters in literal segments", () => {
    const c = compile({ name: "x", path: "/a.b" });
    expect(c.re.test("/a.b")).toBe(true);
    expect(c.re.test("/axb")).toBe(false);
  });

  it("resolves every studio route by name", () => {
    expect(matchRoute(ROUTES, "/")?.name).toBe("overview");
    expect(matchRoute(ROUTES, "/writing")?.name).toBe("library");
    expect(matchRoute(ROUTES, "/writing/drafts")).toMatchObject({ name: "library-status", params: { status: "drafts" } });
    expect(matchRoute(ROUTES, "/collection/notes")).toMatchObject({ name: "collection", params: { collection: "notes" } });
    expect(matchRoute(ROUTES, "/doc/notes-x")?.name).toBe("editor");
    expect(matchRoute(ROUTES, "/doc/notes-x/preview")).toMatchObject({ name: "editor-mode", params: { mode: "preview" } });
    expect(matchRoute(ROUTES, "/new/workbench")).toMatchObject({ name: "new", params: { collection: "workbench" } });
  });
});

describe("href", () => {
  it("fills params, encodes them and drops empty query values", () => {
    expect(href("/doc/:id/:mode", { id: "a b", mode: "source" }, { width: "mobile", empty: "", none: undefined })).toBe("/doc/a%20b/source?width=mobile");
  });
  it("throws on a missing param rather than producing a broken link", () => {
    expect(() => href("/doc/:id")).toThrow(/id/);
  });
});

describe("Router", () => {
  const routes = [
    { name: "a", path: "/a" },
    { name: "b", path: "/b" },
  ] as const;
  let changes: Array<{ to: string | undefined; from: string | undefined }>;
  let router: Router<"a" | "b">;

  beforeEach(() => {
    history.replaceState(null, "", "/a");
    changes = [];
    router = new Router({ routes, onChange: (to: Match | null, from: Match | null) => changes.push({ to: to?.name, from: from?.name }) });
  });
  afterEach(() => {
    router.stop();
    document.body.innerHTML = "";
  });

  it("renders the initial location on start", async () => {
    await router.start();
    expect(changes).toEqual([{ to: "a", from: undefined }]);
    expect(router.current?.name).toBe("a");
  });

  it("navigates with pushState and reports unknown paths as null", async () => {
    await router.start();
    expect(await router.navigate("/b")).toBe(true);
    expect(location.pathname).toBe("/b");
    await router.navigate("/missing");
    expect(changes.at(-1)).toEqual({ to: undefined, from: "b" });
  });

  it("lets a leave guard cancel navigation, and un-registers it", async () => {
    await router.start();
    const guard = vi.fn(async () => false);
    const off = router.beforeLeave(guard);
    expect(await router.navigate("/b")).toBe(false);
    expect(location.pathname).toBe("/a");
    expect(router.current?.name).toBe("a");
    off();
    expect(await router.navigate("/b")).toBe(true);
    expect(guard).toHaveBeenCalledTimes(1);
  });

  it("updates the query without re-rendering", async () => {
    await router.start();
    const n = changes.length;
    router.setQuery({ panel: "history" });
    expect(location.search).toBe("?panel=history");
    expect(router.current?.query.get("panel")).toBe("history");
    router.setQuery({ panel: undefined });
    expect(location.search).toBe("");
    expect(changes.length).toBe(n);
  });

  it("intercepts plain same-origin link clicks only", async () => {
    await router.start();
    const inside = Object.assign(document.createElement("a"), { href: "/b" });
    const external = Object.assign(document.createElement("a"), { href: "/b" });
    external.dataset.external = "";
    const newTab = Object.assign(document.createElement("a"), { href: "/b", target: "_blank" });
    document.body.append(inside, external, newTab);

    // Runs after the router's listener: record its decision, then stop the test DOM from
    // actually following links the router left alone.
    let intercepted = false;
    const after = (e: Event) => {
      intercepted = e.defaultPrevented;
      e.preventDefault();
    };
    document.addEventListener("click", after);
    const click = (el: Element, init: MouseEventInit = {}) => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init }));
      return intercepted;
    };
    expect(click(external)).toBe(false);
    expect(click(newTab)).toBe(false);
    expect(click(inside, { metaKey: true })).toBe(false);
    expect(click(inside)).toBe(true);
    await vi.waitFor(() => expect(router.current?.name).toBe("b"));
    document.removeEventListener("click", after);
  });

  it("marks only in-app link clicks as user navigations (SEC-09)", async () => {
    await router.start();
    expect(router.current?.user).toBe(false); // first load (e.g. a link from another site)
    await router.navigate("/b");
    expect(router.current?.user).toBe(false); // programmatic
    const a = Object.assign(document.createElement("a"), { href: "/a" });
    document.body.append(a);
    a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await vi.waitFor(() => expect(router.current?.name).toBe("a"));
    expect(router.current?.user).toBe(true);
    history.pushState(null, "", "/b");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(router.current?.name).toBe("b"));
    expect(router.current?.user).toBe(false); // back/forward
  });
});
