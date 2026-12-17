/** Scratchpad (a designed placeholder) and settings. The media library is views/media.ts. */
import type { Ctx, View } from "../app.ts";
import { h } from "../lib/dom.ts";
import { prefs, setPrefs, type Theme } from "../lib/prefs.ts";
import { emptyState } from "./empty.ts";

function page(ctx: Ctx, kicker: string, title: string, ...body: (Node | null)[]) {
  return h("div", { class: "page" }, h("header", { class: "page__head" }, h("div", { class: "page__bar" }, ctx.app.menuButton(), h("p", { class: "mono-label page__kicker" }, kicker)), h("h1", { class: "page__title" }, title)), ...body);
}

export function scratchpadView(_m: unknown, ctx: Ctx): View {
  return {
    title: "Scratchpad",
    el: page(
      ctx,
      "Private capture",
      "Scratchpad",
      h("p", { class: "page__lede" }, "Quick notes with no title, slug or metadata. Nothing here is ever published unless you promote it to a draft."),
      emptyState({ title: "The scratchpad is empty", body: "Capture a thought before it goes. Entries can later become drafts.", note: "Capture arrives with persistence (Phase C).", plate: "casco-bay-01", action: { label: "Start a note instead", href: "/new/notes" } }),
    ),
  };
}

export function settingsView(_m: unknown, ctx: Ctx): View {
  const themes: [Theme, string, string][] = [
    ["limestone", "Limestone", "Warm paper, deep ink. The default."],
    ["paper", "Paper", "Brighter and cleaner."],
    ["deep-ink", "Deep Ink", "Dark blue-green, warm cream type."],
  ];
  const p = prefs();
  const group = h(
    "fieldset",
    { class: "set-group" },
    h("legend", { class: "field__label" }, "Writing theme"),
    h(
      "div",
      { class: "theme-pick" },
      ...themes.map(([id, label, desc]) =>
        h(
          "label",
          { class: "theme-opt", "data-theme-preview": id },
          h("input", { type: "radio", name: "theme", value: id, checked: p.theme === id, on: { change: () => setPrefs({ theme: id }) } }),
          h("span", { class: "theme-opt__swatch", "aria-hidden": "true" }, h("span", { class: "theme-opt__title" }, "Aa"), h("span", { class: "theme-opt__line" }), h("span", { class: "theme-opt__line theme-opt__line--short" })),
          h("span", { class: "theme-opt__label" }, label),
          h("span", { class: "theme-opt__desc" }, desc),
        ),
      ),
    ),
  );
  const toggle = (key: "focusDim" | "lineNumbers", label: string, hint: string) =>
    h("label", { class: "check set-check" }, h("input", { type: "checkbox", checked: p[key], on: { change: (e: Event) => setPrefs({ [key]: (e.target as HTMLInputElement).checked }) } }), h("span", null, h("span", null, label), h("span", { class: "field__hint" }, hint)));
  const size = h(
    "fieldset",
    { class: "set-group" },
    h("legend", { class: "field__label" }, "Writing size"),
    h(
      "div",
      { class: "seg", role: "radiogroup", "aria-label": "Writing size" },
      ...[
        [-1, "Smaller"],
        [0, "Default"],
        [1, "Larger"],
      ].map(([v, l]) => h("button", { type: "button", class: "seg__opt", role: "radio", "aria-checked": String(p.textSize === v), on: { click: (e: Event) => (setPrefs({ textSize: v as number }), (e.currentTarget as HTMLElement).parentElement!.querySelectorAll("button").forEach((b) => b.setAttribute("aria-checked", String(b === e.currentTarget)))) } }, l as string)),
    ),
  );
  const api = ctx.api;
  const fake = api.kind === "fake" ? (api as typeof api & { reset(): void }) : null;
  const data =
    fake
      ? h(
          "fieldset",
          { class: "set-group" },
          h("legend", { class: "field__label" }, "Sample data"),
          h("p", { class: "field__hint" }, "This studio runs on a local stand-in for the server, seeded from the site's content. Resetting discards edits made here."),
          h("button", { class: "btn btn--danger btn--sm", type: "button", on: { click: () => (fake.reset(), void ctx.router.navigate("/writing")) } }, "Reset sample library"),
        )
      : h(
          "fieldset",
          { class: "set-group" },
          h("legend", { class: "field__label" }, "Backups"),
          h("p", { class: "field__hint" }, "The studio keeps a full backup every night for 30 days. Download one now: every document's working draft and public copy. The JSON file can include the full revision history."),
          h(
            "p",
            { class: "set-actions" },
            h("a", { class: "btn btn--sm", href: api.exportUrl?.("markdown") ?? "#", download: "" }, "Markdown archive (.tar)"),
            " ",
            h("a", { class: "btn btn--sm", href: `${api.exportUrl?.("json") ?? "#"}&revisions=1`, download: "" }, "Everything, with history (.json)"),
          ),
        );
  // The public site is built from what is published here; this starts that build by hand.
  const rebuildMsg = h("p", { class: "field__hint", role: "status" });
  const rebuildBtn = h("button", { class: "btn btn--sm", type: "button" }, "Rebuild the site") as HTMLButtonElement;
  rebuildBtn.addEventListener("click", async () => {
    rebuildBtn.disabled = true;
    rebuildMsg.textContent = "Starting…";
    try {
      const r = await api.rebuildSite();
      rebuildMsg.textContent = r.started ? "Rebuild started. The site updates in a few minutes; the repository's Actions tab on GitHub shows progress." : r.error === "not_configured" ? "Site rebuilds are not set up here (no GitHub token)." : `The rebuild did not start: ${r.error}`;
    } catch (e) {
      rebuildMsg.textContent = (e as Error).message;
    } finally {
      rebuildBtn.disabled = false;
    }
  });
  const site = h(
    "fieldset",
    { class: "set-group" },
    h("legend", { class: "field__label" }, "Public site"),
    h("p", { class: "field__hint" }, "alanjones.dev is built from what is published here. Publishing rebuilds it; use this if a rebuild did not start."),
    h("p", { class: "set-actions" }, rebuildBtn),
    rebuildMsg,
  );
  return {
    title: "Settings",
    el: page(
      ctx,
      "Preferences",
      "Settings",
      h(
        "div",
        { class: "settings" },
        group,
        size,
        h("fieldset", { class: "set-group" }, h("legend", { class: "field__label" }, "Focus and source"), toggle("focusDim", "Dim surrounding paragraphs in focus mode", "Only the paragraph you are writing stays at full strength."), toggle("lineNumbers", "Line numbers in source mode", "Shown in a quiet gutter.")),
        site,
        data,
      ),
    ),
  };
}
