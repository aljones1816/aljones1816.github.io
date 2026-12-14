/** Overview: personal and quiet. A date, a greeting, what to pick up, what went out. No metrics. */
import type { Ctx, View } from "../app.ts";
import type { DocSummary } from "../api/types.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { COLLECTIONS } from "../lib/collections.ts";
import { formatDate, greeting, relative } from "../lib/text.ts";
import { TERRAIN } from "../api/seed.ts";
import { statusChip } from "./library.ts";

export async function overviewView(_m: unknown, ctx: Ctx): Promise<View> {
  const docs = await ctx.api.listDocuments();
  const working = docs.filter((d) => d.status !== "published").slice(0, 4);
  const published = docs.filter((d) => d.publishedAt && d.collection === "notes").sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "")).slice(0, 4);
  const now = new Date();
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(now);
  // Same idea as the homepage: one study a day.
  const plate = TERRAIN[Math.floor(now.getTime() / 86_400_000) % TERRAIN.length];

  const item = (d: DocSummary, meta: Node) =>
    h("li", { class: "ov-item" }, h("a", { class: "ov-item__link", href: `/doc/${d.id}` }, h("span", { class: "ov-item__title" }, d.title || "Untitled"), h("span", { class: "ov-item__meta" }, meta)));

  const el = h(
    "div",
    { class: "page ov" },
    h("div", { class: "page__bar" }, ctx.app.menuButton()),
    h(
      "section",
      { class: "ov-hero" },
      h(
        "div",
        { class: "ov-hero__text" },
        h("p", { class: "mono-label ov-date" }, h("span", { class: "survey-mark", "aria-hidden": "true" }), h("time", { datetime: now.toISOString().slice(0, 10) }, day)),
        h("h1", { class: "ov-greeting" }, `${greeting(now)}, `, h("em", null, "Alan.")),
        h("p", { class: "ov-sub" }, "The studio is quiet. Pick up where you left off, or start something new."),
        h(
          "div",
          { class: "ov-actions" },
          h("a", { class: "btn btn--primary", href: "/new/notes" }, h("span", { html: icon("write") }), "Start writing"),
          h("a", { class: "btn btn--quiet", href: "/scratchpad" }, h("span", { html: icon("scratch") }), "Scratchpad"),
        ),
      ),
      plate
        ? h(
            "figure",
            { class: "ov-plate" },
            h("img", { src: `/terrain/${plate.id}/static.svg`, alt: plate.description }),
            h("figcaption", { class: "mono" }, h("span", null, plate.caption), h("span", null, "USGS 3DEP")),
          )
        : null,
    ),
    h(
      "div",
      { class: "ov-cols" },
      h(
        "section",
        { class: "ov-col", "aria-labelledby": "ov-continue" },
        h("h2", { class: "ov-col__head mono-label", id: "ov-continue" }, "Continue"),
        working.length ? h("ol", { class: "ov-list", role: "list" }, ...working.map((d) => item(d, h("span", { class: "ov-meta" }, statusChip(d.status), h("span", { class: "mono" }, `${COLLECTIONS[d.collection].singular} · ${relative(d.updatedAt)}`))))) : h("p", { class: "ov-none" }, "Nothing in progress."),
      ),
      h(
        "section",
        { class: "ov-col", "aria-labelledby": "ov-published" },
        h("h2", { class: "ov-col__head mono-label", id: "ov-published" }, "Recently published"),
        h("ol", { class: "ov-list", role: "list" }, ...published.map((d) => item(d, h("span", { class: "mono" }, `Notes · ${formatDate(d.publishedAt!)}`)))),
        h("p", { class: "ov-all" }, h("a", { class: "link-arrow", href: "/writing" }, "All writing", h("span", { html: icon("arrowUpRight", "icon icon--sm") }))),
      ),
    ),
  );
  return { el, title: "Overview" };
}
