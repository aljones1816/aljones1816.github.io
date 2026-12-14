/** Design specimen: every save state, banner and status chip on one page (dev route /_states). */
import type { Ctx, View } from "../app.ts";
import type { SaveState } from "../lib/save.ts";
import { h } from "../lib/dom.ts";
import { icon, ICON_NAMES } from "../lib/icons.ts";
import { saveIndicator, saveLabel } from "./editor.ts";
import { statusChip } from "./library.ts";

export function statesView(_m: unknown, ctx: Ctx): View {
  const now = new Date().toISOString();
  const states: SaveState[] = [
    { kind: "saved", at: now },
    { kind: "unsaved" },
    { kind: "saving" },
    { kind: "offline" },
    { kind: "failed", message: "The server returned 503 Service Unavailable.", retryAt: Date.now() + 5000 },
    { kind: "conflict", theirs: { version: 7, savedAt: now, source: "" } },
  ];
  const row = (s: SaveState) => {
    const l = saveLabel(s);
    return h("tr", null, h("td", null, saveIndicator(s)), h("td", { class: "mono" }, s.kind), h("td", null, l.detail));
  };
  return {
    title: "States",
    el: h(
      "div",
      { class: "page states" },
      h("header", { class: "page__head" }, h("div", { class: "page__bar" }, ctx.app.menuButton(), h("p", { class: "mono-label page__kicker" }, "Design specimen")), h("h1", { class: "page__title" }, "States")),
      h("section", { class: "states__sec" }, h("h2", { class: "mono-label" }, "Save status"), h("p", { class: "page__lede" }, "“Saved” appears only after the server confirms the write. Every other state says plainly what has and has not happened."), h("table", { class: "states__table" }, h("thead", null, h("tr", null, h("th", null, "Indicator"), h("th", null, "State"), h("th", null, "Tooltip and screen-reader text"))), h("tbody", null, ...states.map(row)))),
      h(
        "section",
        { class: "states__sec" },
        h("h2", { class: "mono-label" }, "Banners"),
        h("div", { class: "banner banner--warn", role: "status" }, h("span", { class: "banner__icon", html: icon("cloudOff") }), h("p", { class: "banner__text" }, h("strong", null, "You are offline."), " Your latest changes are not saved yet. Keep this tab open: they will save as soon as the connection returns.")),
        h("div", { class: "banner banner--error" }, h("span", { class: "banner__icon", html: icon("error") }), h("p", { class: "banner__text" }, h("strong", null, "Saving failed."), " The server returned 503 Service Unavailable. Your changes are still here; retrying in 5 s."), h("div", { class: "banner__actions" }, h("button", { class: "btn btn--sm", type: "button" }, "Retry now"))),
        h("div", { class: "banner banner--error" }, h("span", { class: "banner__icon", html: icon("conflict") }), h("p", { class: "banner__text" }, h("strong", null, "This document changed somewhere else."), " Another tab or device saved version 7 at 14:02, after this copy was opened. Your edits here are not saved yet."), h("div", { class: "banner__actions" }, h("button", { class: "btn btn--sm", type: "button" }, "Compare"), h("button", { class: "btn btn--sm", type: "button" }, "Use the other version"), h("button", { class: "btn btn--sm btn--primary", type: "button" }, "Keep mine"))),
      ),
      h("section", { class: "states__sec" }, h("h2", { class: "mono-label" }, "Document state"), h("p", { class: "states__chips" }, statusChip("draft"), statusChip("published"), statusChip("changed"))),
      h("section", { class: "states__sec" }, h("h2", { class: "mono-label" }, `Icons (${ICON_NAMES.length}, drawn for the studio)`), h("ul", { class: "states__icons", role: "list" }, ...ICON_NAMES.map((n) => h("li", null, h("span", { html: icon(n) }), h("span", { class: "mono" }, n))))),
    ),
  };
}
