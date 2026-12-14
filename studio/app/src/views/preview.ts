/**
 * Preview: the document rendered by @survey-studio/render (the renderer the public build uses)
 * inside an isolated frame that loads the public site's own stylesheets: src/styles/global.css,
 * src/styles/editorial.css (note page, text page and masthead), the component CSS, the site's
 * fonts, and the <style> block of SiteHeader.astro, read from the repository at build time.
 * Nothing here is a copy that could drift.
 */
import { parseDocument, renderMarkdown, type Diagnostic, type Resolvers } from "@survey-studio/render";
import globalCss from "@site/src/styles/global.css?inline";
import componentsCss from "../../../packages/render/styles/components.css?inline";
import newsreader from "@site-modules/@fontsource-variable/newsreader/wght.css?inline";
import newsreaderItalic from "@site-modules/@fontsource-variable/newsreader/wght-italic.css?inline";
import bricolage from "@site-modules/@fontsource-variable/bricolage-grotesque/index.css?inline";
import plex400 from "@site-modules/@fontsource/ibm-plex-mono/400.css?inline";
import plex500 from "@site-modules/@fontsource/ibm-plex-mono/500.css?inline";
import editorialCss from "@site/src/styles/editorial.css?inline";
import headerAstro from "@site/src/components/SiteHeader.astro?raw";
import { nav, site } from "@site/src/data/site.ts";
import type { Collection } from "../api/types.ts";
import { h } from "../lib/dom.ts";
import { icon, monogram } from "../lib/icons.ts";
import { formatDate, readingMinutes, wordCount } from "../lib/text.ts";
import { COLLECTIONS } from "../lib/collections.ts";

/** The <style> blocks of an Astro component, with Astro's :global() unwrapped. */
export function astroStyles(src: string): string {
  const out: string[] = [];
  for (const m of src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) out.push(m[1]);
  return out.join("\n").replace(/:global\(((?:[^()]|\([^()]*\))*)\)/g, "$1");
}

// Same order as the public bundle: fonts, global.css, components.css, then the page's own styles.
const SITE_CSS = [newsreader, newsreaderItalic, bricolage, plex400, plex500, globalCss, componentsCss, astroStyles(headerAstro), editorialCss].join("\n");

let katexCss: Promise<string> | undefined;
const loadKatexCss = () => (katexCss ??= import("katex/dist/katex.min.css?inline").then((m) => m.default as string));

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** A frontmatter date for display: formatted when it parses, else the escaped text (never raw HTML). */
const showDate = (s: string) => (Number.isNaN(Date.parse(s)) ? esc(s) : esc(formatDate(s)));

export interface PreviewDoc {
  source: string;
  collection: Collection;
  slug: string;
}

export interface PreviewResult {
  html: string;
  diagnostics: Diagnostic[];
}

/** Build the full HTML page for a document, as the public site would serve it. */
export async function previewHtml(doc: PreviewDoc, resolvers: Resolvers, mediaSrc?: (url: string) => string): Promise<PreviewResult> {
  const parsed = parseDocument(doc.source);
  const d = parsed.data;
  const r = await renderMarkdown(parsed.body, { drafts: { show: true }, resolvers, rawHtml: doc.collection === "pages" ? "trusted" : "sanitize" });
  // Library images the resolver does not know yet (still uploading) keep their Markdown URL; point
  // them at the private API too.
  if (mediaSrc) r.html = r.html.replace(/(<img\b[^>]*?\ssrc=")(\/media\/[a-f0-9]{16}\/[A-Za-z0-9._-]+)"/g, (_m, pre: string, url: string) => `${pre}${mediaSrc(url)}"`);
  const title = esc(String(d.title ?? "Untitled"));
  const desc = esc(String(d.description ?? ""));
  const date = typeof d.date === "string" ? d.date : typeof d.updated === "string" ? d.updated : null;
  const words = wordCount(doc.source);
  const def = COLLECTIONS[doc.collection];
  const tags = Array.isArray(d.tags) ? d.tags.map(String) : [];
  const css = SITE_CSS + (r.html.includes('class="katex') ? await loadKatexCss() : "");
  const header = `<header class="site-header"><div class="wrap site-header__inner"><a class="brand" href="/" aria-label="${esc(site.name)}, home">${monogram(30).replace("<svg", '<svg class="brand__mark"').replace("var(--mark)", "var(--color-oxide)")}<span class="brand__name">${esc(site.name)}</span></a><nav class="site-nav" aria-label="Main"><ul role="list">${nav.map((n) => `<li><a href="${n.href}"${n.href === def.urlPrefix.replace(/\/$/, "") ? ' aria-current="page"' : ""}>${esc(n.label)}</a></li>`).join("")}</ul></nav></div></header>`;
  let main: string;
  if (doc.collection === "pages") {
    main = `<header class="page-header wrap"><p class="mono-label">${title}</p><h1 class="page-title">${title}</h1>${desc ? `<p class="lede">${desc}</p>` : ""}</header><div class="wrap grid prose-page"><aside class="prose-page__rail"></aside><div class="prose prose-page__body">${r.html}</div></div>`;
  } else {
    const kicker = `<a href="${def.urlPrefix}">${esc(def.label)}</a><span aria-hidden="true">/</span>${date ? `<time datetime="${esc(date)}">${showDate(date)}</time>` : ""}${d.draft === true ? '<span class="draft-badge">Draft</span>' : ""}`;
    const meta = [date ? `<div><dt class="mono-label">Published</dt><dd class="mono"><time datetime="${esc(date)}">${showDate(date)}</time></dd></div>` : "", typeof d.updated === "string" ? `<div><dt class="mono-label">Updated</dt><dd class="mono">${showDate(d.updated)}</dd></div>` : "", `<div><dt class="mono-label">Reading</dt><dd class="mono">${esc(typeof d.readingTime === "string" ? d.readingTime : `${readingMinutes(words)} min`)}</dd></div>`, tags.length ? `<div><dt class="mono-label">Filed under</dt><dd class="mono">${esc(tags.join(", "))}</dd></div>` : ""].join("");
    main = `<article class="note"><header class="note__head wrap grid"><p class="note__kicker mono-label">${kicker}</p><h1 class="page-title note__title">${title}</h1>${desc ? `<p class="lede note__deck">${desc}</p>` : ""}</header><div class="note__body wrap grid"><aside class="note__meta" aria-label="About this note"><dl>${meta}</dl></aside><div class="prose note__prose">${r.html}</div></div></article>`;
  }
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><base href="${location.origin}/"><style>${css}</style><style>html{scrollbar-gutter:stable}a{pointer-events:none}</style></head><body>${header}<main id="main">${main}</main></body></html>`;
  return { html, diagnostics: r.diagnostics };
}

export type PreviewWidth = "desktop" | "mobile";

export class PreviewPane {
  el: HTMLElement;
  private frame: HTMLIFrameElement;
  private stage: HTMLElement;
  private note: HTMLElement;
  private seq = 0;
  width: PreviewWidth;

  constructor(private get: () => PreviewDoc, private resolvers: Resolvers, width: PreviewWidth = "desktop", private onWidth?: (w: PreviewWidth) => void, private mediaSrc?: (url: string) => string) {
    this.width = width;
    this.frame = h("iframe", { class: "pv__frame", title: "Preview of the published page", sandbox: "allow-same-origin" });
    this.stage = h("div", { class: "pv__stage", "data-width": width }, h("div", { class: "pv__device" }, this.frame));
    this.note = h("span", { class: "pv__note mono" });
    const opt = (w: PreviewWidth, label: string, ic: string) =>
      h("button", { class: "seg__opt", type: "button", "aria-pressed": String(w === width), "data-w": w, on: { click: () => this.setWidth(w) } }, h("span", { html: icon(ic) }), label);
    this.el = h(
      "section",
      { class: "pv", "aria-label": "Preview" },
      h("div", { class: "pv__bar" }, h("div", { class: "seg", role: "group", "aria-label": "Preview width" }, opt("desktop", "Desktop", "desktop"), opt("mobile", "Phone · 390", "phone")), this.note),
      this.stage,
    );
  }

  setWidth(w: PreviewWidth) {
    this.width = w;
    this.stage.dataset.width = w;
    this.el.querySelectorAll<HTMLButtonElement>("[data-w]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.w === w)));
    this.onWidth?.(w);
  }

  async refresh() {
    const seq = ++this.seq;
    const t0 = performance.now();
    const r = await previewHtml(this.get(), this.resolvers, this.mediaSrc);
    if (seq !== this.seq) return;
    const y = this.frame.contentWindow?.scrollY ?? 0;
    this.frame.srcdoc = r.html;
    this.frame.addEventListener("load", () => this.frame.contentWindow?.scrollTo(0, y), { once: true });
    const errs = r.diagnostics.filter((d) => d.level === "error").length;
    const warns = r.diagnostics.length - errs;
    this.note.textContent = `Rendered by @survey-studio/render with the site's stylesheet · ${Math.round(performance.now() - t0)} ms${errs ? ` · ${errs} error${errs > 1 ? "s" : ""}` : ""}${warns ? ` · ${warns} warning${warns > 1 ? "s" : ""}` : ""}`;
  }
}
