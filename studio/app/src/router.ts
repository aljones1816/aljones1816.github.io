/**
 * A tiny router: path patterns with `:params`, a query string, History API navigation, link
 * interception and leave guards (used to flush an unsaved document before navigating away).
 * No dependencies; ~120 lines.
 */
export type Params = Record<string, string>;

export interface RouteDef<N extends string = string> {
  name: N;
  /** e.g. "/doc/:id/source". A trailing "/*" matches any rest of the path into params.rest. */
  path: string;
}

export interface Match<N extends string = string> {
  name: N;
  params: Params;
  query: URLSearchParams;
  path: string;
  /**
   * True when this navigation came from the user clicking an in-app link.
   * False for the first load, back/forward and programmatic navigation. Routes that change data,
   * such as /new/:collection, act only on a user click; a plain GET of the URL, perhaps from a
   * link on another site, never does (REVIEW_SECURITY SEC-09).
   */
  user?: boolean;
}

interface Compiled<N extends string> {
  def: RouteDef<N>;
  re: RegExp;
  keys: string[];
}

export function compile<N extends string>(def: RouteDef<N>): Compiled<N> {
  const keys: string[] = [];
  let src = def.path.replace(/\/+$/, "") || "/";
  const rest = src.endsWith("/*");
  if (rest) src = src.slice(0, -2);
  const body = src
    .split("/")
    .map((seg) => {
      if (seg.startsWith(":")) {
        keys.push(seg.slice(1));
        return "([^/]+)";
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  if (rest) keys.push("rest");
  const re = new RegExp(`^${body === "" ? "" : body}${rest ? "(?:/(.*))?" : ""}/?$`);
  return { def, re, keys };
}

export function matchRoute<N extends string>(routes: readonly RouteDef<N>[] | Compiled<N>[], url: string): Match<N> | null {
  const u = new URL(url, "http://studio.local");
  const path = decodeURI(u.pathname).replace(/\/{2,}/g, "/");
  for (const r of routes) {
    const c = "re" in r ? r : compile(r);
    const m = c.re.exec(path);
    if (!m) continue;
    const params: Params = {};
    c.keys.forEach((k, i) => {
      if (m[i + 1] !== undefined) params[k] = decodeURIComponent(m[i + 1]);
    });
    return { name: c.def.name, params, query: u.searchParams, path: u.pathname + u.search };
  }
  return null;
}

/** Build a path from a pattern: href("/doc/:id", { id: "a b" }) → "/doc/a%20b". */
export function href(pattern: string, params: Params = {}, query?: Record<string, string | undefined>): string {
  let out = pattern.replace(/:([A-Za-z_]\w*)/g, (_, k) => {
    if (params[k] === undefined) throw new Error(`Missing route param "${k}" for ${pattern}`);
    return encodeURIComponent(params[k]);
  });
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") q.set(k, v);
  const qs = q.toString();
  if (qs) out += "?" + qs;
  return out;
}

export type Guard = (to: Match | null, from: Match | null) => boolean | Promise<boolean>;

export interface RouterOptions<N extends string> {
  routes: readonly RouteDef<N>[];
  onChange: (match: Match<N> | null, prev: Match<N> | null) => void;
  /** Where the app is mounted (default "/"). */
  base?: string;
  win?: Window;
}

export class Router<N extends string = string> {
  private compiled: Compiled<N>[];
  private guards = new Set<Guard>();
  current: Match<N> | null = null;
  private win: Window;
  private onPop = () => void this.resolve(this.location(), { fromPop: true });
  private onClick = (e: MouseEvent) => this.intercept(e);

  constructor(private opts: RouterOptions<N>) {
    this.compiled = opts.routes.map((r) => compile(r));
    this.win = opts.win ?? window;
  }

  start() {
    this.win.addEventListener("popstate", this.onPop);
    this.win.document.addEventListener("click", this.onClick);
    return this.resolve(this.location(), { replace: true });
  }

  stop() {
    this.win.removeEventListener("popstate", this.onPop);
    this.win.document.removeEventListener("click", this.onClick);
  }

  match(url: string) {
    return matchRoute(this.compiled, url);
  }

  /** Register a guard; return false (or resolve false) to cancel navigation. Returns an unsubscribe. */
  beforeLeave(g: Guard) {
    this.guards.add(g);
    return () => this.guards.delete(g);
  }

  navigate(to: string, o: { replace?: boolean; user?: boolean } = {}) {
    return this.resolve(to, o);
  }

  /** Update the query string without a navigation (e.g. which panel is open). */
  setQuery(patch: Record<string, string | undefined>, o: { replace?: boolean } = { replace: true }) {
    const u = new URL(this.location(), "http://studio.local");
    for (const [k, v] of Object.entries(patch)) (v === undefined || v === "" ? u.searchParams.delete(k) : u.searchParams.set(k, v));
    const next = u.pathname + (u.search ? u.search : "");
    this.win.history[o.replace ? "replaceState" : "pushState"](null, "", this.withBase(next));
    if (this.current) this.current = { ...this.current, query: u.searchParams, path: next };
  }

  private location() {
    const l = this.win.location;
    const base = this.opts.base ?? "/";
    let p = l.pathname;
    if (base !== "/" && p.startsWith(base)) p = "/" + p.slice(base.length).replace(/^\//, "");
    return p + l.search;
  }

  private withBase(p: string) {
    const base = (this.opts.base ?? "/").replace(/\/$/, "");
    return base + p;
  }

  private async resolve(to: string, o: { replace?: boolean; fromPop?: boolean; user?: boolean }) {
    const next = this.match(to);
    const prev = this.current;
    const sameDoc = prev && next && prev.path === next.path;
    if (!sameDoc && !o.replace) {
      for (const g of this.guards) {
        if (!(await g(next, prev))) {
          // Undo the browser's history move if this came from back/forward.
          if (o.fromPop && prev) this.win.history.pushState(null, "", this.withBase(prev.path));
          return false;
        }
      }
    }
    if (!o.fromPop) this.win.history[o.replace ? "replaceState" : "pushState"](null, "", this.withBase(to));
    this.current = next ? { ...next, user: !!o.user && !o.fromPop } : null;
    this.opts.onChange(this.current, prev);
    return true;
  }

  private intercept(e: MouseEvent) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.("a");
    if (!a || a.target || a.hasAttribute("download") || a.dataset.external !== undefined) return;
    const url = new URL(a.href, this.win.location.href);
    if (url.origin !== this.win.location.origin) return;
    e.preventDefault();
    void this.navigate(url.pathname + url.search, { user: true });
  }
}
