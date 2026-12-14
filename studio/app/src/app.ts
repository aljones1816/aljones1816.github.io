/**
 * The studio shell: sidebar, main region, route → view. Views are plain objects with an element
 * and an optional destroy(); the router's leave guards let the editor flush before navigating.
 */
import { Router, type Match, type RouteDef } from "./router.ts";
import type { DocSummary, StudioClient } from "./api/types.ts";
import type { LocalStore } from "./lib/journal.ts";
import { h, clear } from "./lib/dom.ts";
import { icon, monogram } from "./lib/icons.ts";
import { prefs, setPrefs } from "./lib/prefs.ts";
import { COLLECTIONS, COLLECTION_ORDER } from "./lib/collections.ts";

export const ROUTES = [
  { name: "overview", path: "/" },
  { name: "library", path: "/writing" },
  { name: "library-status", path: "/writing/:status" },
  { name: "collection", path: "/collection/:collection" },
  { name: "scratchpad", path: "/scratchpad" },
  { name: "media", path: "/media" },
  { name: "settings", path: "/settings" },
  { name: "new", path: "/new/:collection" },
  { name: "editor", path: "/doc/:id" },
  { name: "editor-mode", path: "/doc/:id/:mode" },
  { name: "states", path: "/_states" },
] as const satisfies readonly RouteDef[];

export type RouteName = (typeof ROUTES)[number]["name"];

export interface View {
  el: HTMLElement;
  title: string;
  destroy?(): void;
  /** Called when only the query string or mode changed; return true if handled in place. */
  update?(m: Match<RouteName>): boolean;
}

export interface Ctx {
  api: StudioClient;
  router: Router<RouteName>;
  app: App;
  /** The local journal and document cache (IndexedDB). */
  store: LocalStore;
  /** This tab's id: multi-tab ownership and per-tab autosave coalescing. */
  tabId: string;
}

type ViewFactory = (m: Match<RouteName>, ctx: Ctx) => View | Promise<View>;

export class App {
  root: HTMLElement;
  sidebar: HTMLElement;
  main: HTMLElement;
  router: Router<RouteName>;
  view: View | null = null;
  private recent: HTMLElement;
  private factories = new Map<RouteName, ViewFactory>();
  private backdrop: HTMLElement;
  private seq = 0;

  constructor(
    mount: HTMLElement,
    public api: StudioClient,
    public store: LocalStore,
    public tabId: string,
  ) {
    this.recent = h("ol", { class: "side__recent", role: "list" });
    this.sidebar = this.buildSidebar();
    this.main = h("main", { id: "main", class: "main", tabindex: "-1" });
    this.backdrop = h("div", { class: "drawer-backdrop", hidden: true, on: { click: () => this.drawer(false) } });
    this.root = h(
      "div",
      { class: "app", "data-sidebar": prefs().sidebar ? "open" : "closed" },
      h("a", { class: "skip-link", href: "#main", on: { click: (e: Event) => (e.preventDefault(), this.main.focus()) } }, "Skip to content"),
      this.sidebar,
      this.backdrop,
      this.main,
    );
    clear(mount);
    mount.append(this.root);
    this.router = new Router<RouteName>({ routes: ROUTES, onChange: (m, prev) => void this.render(m, prev) });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.root.classList.contains("drawer-open")) this.drawer(false);
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        this.toggleSidebar();
      }
    });
  }

  on(name: RouteName, f: ViewFactory) {
    this.factories.set(name, f);
    return this;
  }

  start() {
    return this.router.start();
  }

  // ---------------- sidebar ----------------

  private buildSidebar() {
    const nav = (href: string, label: string, ic: string, extra?: Node) =>
      h("li", null, h("a", { class: "side__link", href, "data-nav": href }, h("span", { html: icon(ic) }), h("span", { class: "side__label" }, label), extra ?? null));
    const count = (k: string) => h("span", { class: "side__count", "data-count": k });
    return h(
      "div",
      { class: "side", id: "sidebar" },
      h(
        "header",
        { class: "side__top" },
        h(
        "div",
        { class: "side__brand" },
        h("a", { class: "side__home", href: "/", "aria-label": "Survey Studio, overview" }, h("span", { html: monogram(26) }), h("span", { class: "side__wordmark" }, "studio")),
        h("button", { class: "icon-btn side__collapse", type: "button", "aria-label": "Hide sidebar", title: "Hide sidebar (Ctrl+\\)", html: icon("sidebar"), on: { click: () => this.toggleSidebar(false) } }),
      ),
      h(
        "div",
        { class: "side__new" },
        h("a", { class: "btn side__new-btn", href: "/new/notes" }, h("span", { html: icon("plus") }), "New note"),
      ),
      ),
      h(
        "nav",
        { class: "side__nav", "aria-label": "Writing" },
        h("ul", { role: "list" }, nav("/", "Overview", "overview"), nav("/writing", "All writing", "writing", count("all")), nav("/writing/drafts", "Drafts", "draft", count("draft")), nav("/writing/published", "Published", "published", count("published")), nav("/scratchpad", "Scratchpad", "scratch")),
        h("p", { class: "side__heading mono-label", id: "side-coll" }, "Collections"),
        h("ul", { role: "list", "aria-labelledby": "side-coll" }, ...COLLECTION_ORDER.map((c) => nav(`/collection/${c}`, COLLECTIONS[c].label, COLLECTIONS[c].icon, count(c))), nav("/media", "Media library", "media")),
        h("p", { class: "side__heading mono-label", id: "side-recent" }, "Recently edited"),
        h("nav", { "aria-labelledby": "side-recent" }, this.recent),
      ),
      h(
        "nav",
        { class: "side__foot", "aria-label": "Studio" },
        h("a", { class: "side__link", href: "/settings", "data-nav": "/settings" }, h("span", { html: icon("settings") }), h("span", { class: "side__label" }, "Settings")),
        h("a", { class: "side__link", href: "https://alanjones.dev", target: "_blank", rel: "noopener", "data-external": "" }, h("span", { html: icon("external") }), h("span", { class: "side__label" }, "alanjones.dev"), h("span", { class: "visually-hidden" }, "(opens the public site in a new tab)")),
      ),
    );
  }

  async refreshSidebar() {
    let all: DocSummary[];
    try {
      all = await this.api.listDocuments();
    } catch {
      return; // offline or server down: keep the last counts
    }
    const counts: Record<string, number> = { all: all.length, draft: 0, published: 0 };
    for (const d of all) {
      counts[d.collection] = (counts[d.collection] ?? 0) + 1;
      if (d.status === "draft") counts.draft++;
      else counts.published++;
    }
    this.sidebar.querySelectorAll<HTMLElement>("[data-count]").forEach((e) => (e.textContent = String(counts[e.dataset.count!] ?? 0)));
    clear(this.recent);
    for (const d of all.slice(0, 4)) this.recent.append(h("li", null, recentLink(d)));
  }

  private markNav(m: Match<RouteName> | null) {
    const path = m ? new URL(m.path, "http://x").pathname : "";
    let cur = path;
    if (m?.name === "editor" || m?.name === "editor-mode") cur = "";
    this.sidebar.querySelectorAll<HTMLAnchorElement>("[data-nav]").forEach((a) => {
      if (a.dataset.nav === cur) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    this.sidebar.querySelectorAll<HTMLAnchorElement>(".side__recent a").forEach((a) => {
      if (m && (m.name === "editor" || m.name === "editor-mode") && a.dataset.id === m.params.id) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
  }

  toggleSidebar(open = this.root.dataset.sidebar !== "open") {
    if (matchMedia("(max-width: 959px)").matches) return this.drawer(open);
    this.root.dataset.sidebar = open ? "open" : "closed";
    setPrefs({ sidebar: open });
    document.dispatchEvent(new CustomEvent("studio:sidebar"));
  }

  /** Narrow screens: the sidebar is a modal drawer. */
  drawer(open: boolean) {
    this.root.classList.toggle("drawer-open", open);
    this.backdrop.hidden = !open;
    this.sidebar.toggleAttribute("inert", false);
    if (open) {
      this.sidebar.setAttribute("role", "dialog");
      this.sidebar.setAttribute("aria-modal", "true");
      this.sidebar.setAttribute("aria-label", "Studio navigation");
      this.sidebar.querySelector<HTMLElement>(".side__home")?.focus();
      this.main.setAttribute("inert", "");
    } else {
      this.sidebar.removeAttribute("role");
      this.sidebar.removeAttribute("aria-modal");
      this.sidebar.removeAttribute("aria-label");
      this.main.removeAttribute("inert");
      document.querySelector<HTMLElement>("[data-menu-btn]")?.focus();
    }
  }

  /** A button that opens the sidebar: on narrow screens the drawer, on desktop when collapsed. */
  menuButton(): HTMLButtonElement {
    return h("button", { class: "icon-btn menu-btn", type: "button", "data-menu-btn": "", "aria-label": "Show navigation", "aria-controls": "sidebar", html: icon("menu"), on: { click: () => this.toggleSidebar(true) } });
  }

  // ---------------- routing ----------------

  private async render(m: Match<RouteName> | null, prev: Match<RouteName> | null) {
    const seq = ++this.seq;
    this.drawer(false);
    this.markNav(m);
    if (m && prev && this.view?.update && m.name.startsWith("editor") && prev.name.startsWith("editor") && m.params.id === prev.params.id) {
      if (this.view.update(m)) return;
    }
    const f = m ? this.factories.get(m.name) : undefined;
    const old = this.view;
    let next: View;
    try {
      next = f ? await f(m!, { api: this.api, router: this.router, app: this, store: this.store, tabId: this.tabId }) : notFound();
    } catch (e) {
      next = notFound((e as Error).message);
    }
    if (seq !== this.seq) return next.destroy?.();
    old?.destroy?.();
    clear(this.main);
    this.main.append(next.el);
    this.view = next;
    document.title = `${next.title} · Survey Studio`;
    this.root.dataset.route = m?.name ?? "none";
    void this.refreshSidebar().then(() => this.markNav(m));
    if (prev) this.main.focus({ preventScroll: true });
    window.scrollTo?.(0, 0);
  }
}

function recentLink(d: DocSummary) {
  return h("a", { class: "side__doc", href: `/doc/${d.id}`, "data-id": d.id }, h("span", { class: `status__mark status__mark--${d.status}`, "aria-hidden": "true" }), h("span", { class: "side__doc-title" }, d.title || "Untitled"));
}

function notFound(msg = "There is nothing at this address."): View {
  return {
    title: "Not found",
    el: h("div", { class: "page page--narrow" }, h("p", { class: "mono-label" }, "404"), h("h1", { class: "page__title" }, "Not found"), h("p", { class: "page__lede" }, msg), h("p", null, h("a", { class: "btn", href: "/writing" }, "All writing"))),
  };
}
