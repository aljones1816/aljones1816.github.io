/**
 * Library: an editorial list, not a card grid. Status tabs, collection filter, search, sort.
 * The filter state lives in the URL (?q=, ?c=, ?sort=) so it survives refresh and back/forward.
 */
import type { Match } from "../router.ts";
import type { Ctx, RouteName, View } from "../app.ts";
import { MAX_LISTED_DOCUMENTS, type Collection, type DocStatus, type DocSummary, type ListQuery } from "../api/types.ts";
import { h, clear } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { COLLECTIONS, COLLECTION_ORDER } from "../lib/collections.ts";
import { formatDate, plural, relative } from "../lib/text.ts";
import { emptyState } from "./empty.ts";

const STATUS_PATH: Record<string, DocStatus | undefined> = { drafts: "draft", published: "published", changed: "changed" };
export const STATUS_LABEL: Record<DocStatus, string> = { draft: "Draft", published: "Published", changed: "Unpublished changes" };

export function statusChip(s: DocStatus) {
  return h("span", { class: `status status--${s}` }, h("span", { class: "status__mark", "aria-hidden": "true" }), STATUS_LABEL[s]);
}

export async function libraryView(m: Match<RouteName>, ctx: Ctx): Promise<View> {
  const statusKey = m.name === "library-status" ? m.params.status : "";
  const status = STATUS_PATH[statusKey];
  const collection = (m.name === "collection" ? m.params.collection : m.query.get("c") || undefined) as Collection | undefined;
  if (collection && !COLLECTIONS[collection]) throw new Error(`No collection “${collection}”.`);
  const q: ListQuery = { search: m.query.get("q") ?? "", sort: (m.query.get("sort") as ListQuery["sort"]) || "updated", collection };

  const all = await ctx.api.listDocuments({ collection });
  const counts = { all: all.length, draft: all.filter((d) => d.status === "draft").length, published: all.filter((d) => d.status !== "draft").length, changed: all.filter((d) => d.status === "changed").length };

  const title = collection ? COLLECTIONS[collection].label : status === "draft" ? "Drafts" : status === "published" ? "Published" : status === "changed" ? "Unpublished changes" : "All writing";
  const base = collection ? `/collection/${collection}` : "/writing";

  const list = h("ol", { class: "doc-list", role: "list", "aria-label": title, "aria-busy": "false" });
  const live = h("p", { class: "visually-hidden", role: "status" });
  const search = h("input", {
    class: "lib-search__input",
    type: "search",
    name: "q",
    value: q.search ?? "",
    placeholder: "Search titles, text and tags",
    autocomplete: "off",
    "aria-label": "Search writing",
  });
  const sort = h(
    "select",
    { class: "select select--quiet", "aria-label": "Sort by" },
    ...(
      [
        ["updated", "Last edited"],
        ["created", "Created"],
        ["published", "Published"],
        ["title", "Title"],
      ] as const
    ).map(([v, l]) => h("option", { value: v, selected: q.sort === v }, l)),
  );

  const tab = (key: string, label: string | Node, n: number, href: string) =>
    h("a", { class: "tabs__tab", href, "aria-current": key === (statusKey || "all") ? "page" : undefined }, label, h("span", { class: "tabs__count" }, String(n)));
  const statusTabs = collection
    ? null
    : h(
        "nav",
        { class: "tabs lib-tabs", "aria-label": "Filter by state" },
        tab("all", "All", counts.all, "/writing"),
        tab("drafts", "Drafts", counts.draft, "/writing/drafts"),
        tab("published", "Published", counts.published, "/writing/published"),
        tab("changed", h("span", null, h("span", { class: "lib-tabs__wide" }, "Unpublished changes"), h("span", { class: "lib-tabs__narrow", "aria-hidden": "true" }, "Changed")), counts.changed, "/writing/changed"),
      );

  const collFilter = h(
    "div",
    { class: "seg lib-coll", role: "group", "aria-label": "Collection" },
    h("a", { class: "seg__opt", href: collection ? "/writing" : base, "aria-current": !collection ? "page" : undefined }, "All"),
    ...COLLECTION_ORDER.map((c) => h("a", { class: "seg__opt", href: `/collection/${c}`, "aria-current": collection === c ? "page" : undefined }, COLLECTIONS[c].label)),
  );

  async function refresh() {
    list.setAttribute("aria-busy", "true");
    const docs = await ctx.api.listDocuments({ ...q, status: status === "published" ? undefined : status });
    const shown = status === "published" ? docs.filter((d) => d.status !== "draft") : docs;
    clear(list);
    if (!shown.length) {
      list.append(
        h(
          "li",
          { class: "doc-list__empty" },
          q.search
            ? emptyState({ title: `Nothing matches “${q.search}”`, body: "Search looks at titles, descriptions, tags and the full text. Try fewer words.", action: { label: "Clear search", onClick: () => ((search.value = ""), update({ q: "" })) }, plate: "gaviota-coast-01" })
            : emptyState({ title: `No ${title.toLowerCase()} yet`, body: "Anything you start appears here, newest first.", action: { label: "New note", href: "/new/notes" }, plate: "casco-bay-01" }),
        ),
      );
    } else for (const d of shown) list.append(row(d));
    // The server lists at most MAX_LISTED_DOCUMENTS; say so rather than look complete (M7).
    if (docs.length >= MAX_LISTED_DOCUMENTS) list.append(h("li", { class: "doc-list__empty", "data-truncated": "" }, `Showing the first ${docs.length.toLocaleString("en-GB")} documents. Narrow the list with search or a collection to see the rest.`));
    list.setAttribute("aria-busy", "false");
    live.textContent = q.search ? `${plural(shown.length, "result")} for ${q.search}` : plural(shown.length, "document");
    countEl.textContent = plural(shown.length, "document");
  }

  function update(patch: Partial<Record<"q" | "sort", string>>) {
    if (patch.q !== undefined) q.search = patch.q;
    if (patch.sort !== undefined) q.sort = patch.sort as ListQuery["sort"];
    ctx.router.setQuery({ q: q.search || undefined, sort: q.sort === "updated" ? undefined : q.sort });
    void refresh();
  }

  let t: ReturnType<typeof setTimeout>;
  search.addEventListener("input", () => {
    clearTimeout(t);
    t = setTimeout(() => update({ q: search.value }), 180);
  });
  sort.addEventListener("change", () => update({ sort: sort.value }));

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "/" && !(e.target as Element).closest("input, textarea, [contenteditable]")) {
      e.preventDefault();
      search.focus();
    }
  };
  document.addEventListener("keydown", onKey);

  const countEl = h("span", { class: "mono" });
  const el = h(
    "div",
    { class: "page lib" },
    h(
      "header",
      { class: "page__head lib-head" },
      h("div", { class: "page__bar" }, ctx.app.menuButton(), h("p", { class: "mono-label page__kicker" }, collection ? `Collection · ${COLLECTIONS[collection].dir}` : "Library")),
      h(
        "div",
        { class: "lib-head__row" },
        h("h1", { class: "page__title" }, title),
        h("a", { class: "btn btn--primary lib-head__new", href: `/new/${collection ?? "notes"}` }, h("span", { html: icon("plus") }), collection ? `New ${COLLECTIONS[collection].singular.toLowerCase()}` : "New note"),
      ),
    ),
    statusTabs,
    h(
      "div",
      { class: "lib-tools" },
      h("label", { class: "lib-search" }, h("span", { html: icon("search") }), search, h("kbd", { class: "kbd lib-search__kbd", "aria-hidden": "true" }, "/")),
      collection ? null : collFilter,
      h("div", { class: "lib-tools__end" }, countEl, sort),
    ),
    h(
      "div",
      { class: "doc-list__head", "aria-hidden": "true" },
      h("span", { class: "mono-label" }, "Title"),
      h("span", { class: "mono-label" }, "Collection"),
      h("span", { class: "mono-label" }, "State"),
      h("span", { class: "mono-label" }, "Edited"),
    ),
    list,
    live,
  );
  await refresh();
  return { el, title, destroy: () => document.removeEventListener("keydown", onKey) };
}

function row(d: DocSummary) {
  const c = COLLECTIONS[d.collection];
  const edited = h("time", { datetime: d.updatedAt, title: formatDate(d.updatedAt) }, relative(d.updatedAt));
  return h(
    "li",
    { class: `doc-row doc-row--${d.status}` },
    h(
      "a",
      { class: "doc-row__link", href: `/doc/${d.id}` },
      h(
        "span",
        { class: "doc-row__main" },
        h("span", { class: "doc-row__title" }, d.title || "Untitled"),
        d.description ? h("span", { class: "doc-row__desc" }, d.description) : h("span", { class: "doc-row__desc doc-row__desc--none" }, "No description yet"),
        h(
          "span",
          { class: "doc-row__meta mono" },
          h("span", null, `${c.urlPrefix.replace(/#$/, "")}${d.slug}`),
          d.tags.length ? h("span", null, d.tags.join(", ")) : null,
          h("span", null, plural(d.words, "word")),
        ),
      ),
      h("span", { class: "doc-row__coll mono-label" }, h("span", { html: icon(c.icon, "icon icon--sm") }), c.singular),
      h("span", { class: "doc-row__state" }, statusChip(d.status)),
      h("span", { class: "doc-row__edited mono" }, edited),
    ),
  );
}
