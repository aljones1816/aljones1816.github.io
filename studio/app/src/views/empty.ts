/** Empty states: a small terrain plate from the site's own studies, a plain sentence, one action. */
import { h } from "../lib/dom.ts";
import { TERRAIN } from "../api/seed.ts";

export function emptyState(o: { title: string; body: string; action?: { label: string; href?: string; onClick?: () => void }; plate?: string; note?: string }) {
  const t = TERRAIN.find((x) => x.id === o.plate) ?? TERRAIN[0];
  const action = o.action
    ? o.action.href
      ? h("a", { class: "btn", href: o.action.href }, o.action.label)
      : h("button", { class: "btn", type: "button", on: { click: () => o.action!.onClick?.() } }, o.action.label)
    : null;
  return h(
    "div",
    { class: "empty" },
    t
      ? h(
          "figure",
          { class: "empty__plate" },
          h("img", { src: `/terrain/${t.id}/static.svg`, alt: "", loading: "lazy", width: "160", height: "142" }),
          h("figcaption", { class: "mono" }, t.caption),
        )
      : null,
    h("div", { class: "empty__text" }, h("h2", { class: "empty__title" }, o.title), h("p", { class: "empty__body" }, o.body), o.note ? h("p", { class: "empty__note mono" }, o.note) : null, action),
  );
}
