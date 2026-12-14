/**
 * AST → HTML. Escaping by construction: every text and attribute value goes through
 * escapeText/escapeAttr; element and attribute names come from this file, never from input.
 * The only input-controlled markup is raw HTML, which goes through the allowlist sanitizer
 * (sanitize.ts) unless `rawHtml: "trusted"` (spec conformance tests only).
 */
import type { MdNode } from "./ast.ts";
import { textContent } from "./ast.ts";
import { escapeAttr, escapeHtml, escapeText, normalizeURI } from "./util.ts";
import { sanitizeHtml, safeUrl, type HtmlProfile } from "./sanitize.ts";

export interface HtmlOptions {
  dialect: "spec" | "site";
  rawHtml: "trusted" | "sanitize" | "escape";
  /** Raw-HTML allowlist profile for "sanitize" (default "default"). */
  htmlProfile?: HtmlProfile;
  /** Render a directive node; return undefined to fall back to the generic unknown-directive output. */
  directive?: (node: MdNode, r: HtmlRenderer) => string | undefined;
  /** Syntax highlighter: returns a complete `<pre>…</pre>` or undefined for the plain fallback. */
  highlight?: (code: string, lang: string, meta: string | null) => string | undefined;
  math?: (tex: string, display: boolean) => string;
  slug?: (text: string, depth: number) => string;
  /** Element filter (e.g. draft placeholders): return "drop", a class to add, or undefined. */
  elementHook?: (tag: string, text: string) => "drop" | { addClass: string } | undefined;
  /**
   * Responsive images: given an image URL, return its intrinsic size and variants (studio media,
   * `/media/<id>/<file>`), or undefined to render a plain `<img>`.
   */
  image?: (url: string) => ImageInfo | undefined;
  warn?: (msg: string, node?: MdNode) => void;
}

export interface ImageInfo {
  /** URL to use for `src` (defaults to the written URL). */
  src?: string;
  width?: number;
  height?: number;
  /** `srcset` candidates, already formatted ("/a 640w, /b 1024w"). */
  srcset?: string;
}

/** Prefix of the diagnostic for raw HTML the sanitizer removed (SEC-03: says what really happens). */
export const REMOVED_HTML = "HTML removed from the published page (it stays visible in the public repository source):";

/** Marks an element removed by elementHook: like Sätteri, its separating newlines are kept. */
const DROPPED = "\u0003";
/** An image in the text column: at most the 53ch measure (about 42rem), else the viewport. */
export const DEFAULT_SIZES = "(min-width: 46rem) 42rem, 100vw";

export class HtmlRenderer {
  o: HtmlOptions;
  footnoteOrder: string[] = [];
  footnoteRefCount = new Map<string, number>();
  footnoteDefs = new Map<string, MdNode>();
  /** `sizes` for the next responsive image; components set it around their images. */
  sizes: string | null = null;
  constructor(o: HtmlOptions) {
    this.o = o;
  }

  get spec() {
    return this.o.dialect === "spec";
  }
  text(s: string) {
    return this.spec ? escapeHtml(s) : escapeText(s);
  }
  attr(s: string) {
    return this.spec ? escapeHtml(s) : escapeAttr(s);
  }
  void(tag: string, attrs = "") {
    return this.spec ? `<${tag}${attrs} />` : `<${tag}${attrs}>`;
  }
  /** Normalized URL, or null when its scheme is not allowed (the attribute is then omitted). */
  url(u: string, kind: "href" | "src"): string | null {
    const n = normalizeURI(u);
    if (this.spec) return n;
    const safe = safeUrl(n, kind);
    if (safe === null) this.o.warn?.(`Blocked unsafe URL "${u}"`);
    return safe;
  }

  render(root: MdNode): string {
    for (const c of root.children ?? []) this.collectFootnotes(c);
    let out = this.blocks(root.children ?? []);
    if (!this.spec && this.footnoteOrder.length) out += (out ? "\n" : "") + this.footnoteSection();
    return out;
  }

  collectFootnotes(n: MdNode) {
    if (n.type === "footnoteDefinition" && !this.footnoteDefs.has(n.identifier!)) this.footnoteDefs.set(n.identifier!, n);
    for (const c of n.children ?? []) this.collectFootnotes(c);
  }

  blocks(nodes: MdNode[], tight = false): string {
    const parts: string[] = [];
    for (const n of nodes) {
      const s = this.block(n, tight);
      if (s !== "") parts.push(s);
    }
    return parts.join("\n").replace(/\u0003/g, "");
  }

  hook(tag: string, inner: string, node: MdNode, attrs = ""): string {
    const h = this.o.elementHook?.(tag, textContent(node));
    if (h === "drop") return DROPPED;
    if (h) attrs = addClass(attrs, h.addClass, this);
    return `<${tag}${attrs}>${inner}</${tag}>`;
  }

  block(n: MdNode, tight = false): string {
    switch (n.type) {
      case "paragraph": {
        const inner = this.inlines(n.children ?? []);
        if (tight) return inner; // no <p> element in a tight list item; hooks apply to the <li>
        return this.hook("p", inner, n);
      }
      case "heading": {
        const tag = "h" + n.depth;
        const inner = this.inlines(n.children ?? []);
        const h = this.o.elementHook?.(tag, textContent(n));
        if (h === "drop") return DROPPED;
        let attrs = "";
        if (this.o.slug) attrs += ` id="${this.attr(this.o.slug(textContent(n), n.depth ?? 1))}"`;
        if (h) attrs = addClass(attrs, h.addClass, this);
        return `<${tag}${attrs}>${inner}</${tag}>`;
      }
      case "thematicBreak":
        return this.void("hr");
      case "blockquote": {
        const inner = this.blocks(n.children ?? []);
        return `<blockquote>\n${inner}${inner ? "\n" : ""}</blockquote>`;
      }
      case "list":
        return this.list(n);
      case "code":
        return this.code(n);
      case "math":
        return this.o.math ? this.o.math(n.value ?? "", true) : `<pre class="math math-display"><code>${this.text(n.value ?? "")}</code></pre>`;
      case "html":
        return this.raw(n.value ?? "", true, n);
      case "table":
        return this.table(n);
      case "definition":
        return "";
      case "footnoteDefinition":
        return this.spec ? "" : "";
      case "containerDirective":
      case "leafDirective": {
        const custom = this.o.directive?.(n, this);
        if (custom !== undefined) return custom;
        return this.unknownDirective(n);
      }
      default:
        this.o.warn?.(`Unknown node type "${n.type}"`, n);
        return "";
    }
  }

  unknownDirective(n: MdNode): string {
    // Never silently dropped: the content is rendered inside a marked wrapper and a warning is
    // raised so validation can block publishing.
    this.o.warn?.(`Unsupported directive "${n.name}"`, n);
    const inner = n.type === "containerDirective" ? this.blocks(n.children ?? []) : this.inlines(n.labelChildren ?? []);
    const tag = n.type === "containerDirective" ? "div" : "p";
    return `<${tag} class="directive-unsupported" data-directive="${this.attr(n.name ?? "")}">${n.type === "containerDirective" ? "\n" : ""}${inner}${n.type === "containerDirective" && inner ? "\n" : ""}</${tag}>`;
  }

  list(n: MdNode): string {
    const tag = n.ordered ? "ol" : "ul";
    let attrs = n.ordered && n.start !== null && n.start !== undefined && n.start !== 1 ? ` start="${n.start}"` : "";
    const isTask = (n.children ?? []).some((c) => c.checked === true || c.checked === false);
    if (isTask && !this.spec) attrs += ' class="contains-task-list"';
    const tight = !n.spread;
    const items = (n.children ?? []).map((item) => {
      let inner = "";
      const kids = item.children ?? [];
      let check = "";
      if (item.checked === true || item.checked === false) {
        check = `<input type="checkbox"${item.checked ? (this.spec ? ' checked=""' : " checked") : ""}${this.spec ? ' disabled=""' : " disabled"}>`;
        if (this.spec) check = check.replace(/>$/, " />");
      }
      if (tight) {
        const parts: string[] = [];
        kids.forEach((k, i) => {
          const s = this.block(k, true);
          if (s === "" && k.type === "paragraph") return;
          parts.push(k.type === "paragraph" ? s : (i === 0 ? "\n" : "\n") + s + "\n");
        });
        inner = parts.join("").replace(/\n\n/g, "\n");
        if (check) inner = check + (inner && !inner.startsWith("\n") ? " " : "") + inner;
      } else {
        inner = this.blocks(kids);
        if (check) inner = inner.replace(/^<p>/, "<p>" + check + " ");
        inner = inner ? "\n" + inner + "\n" : "";
        if (check && !inner) inner = check;
      }
      let liAttrs = check && !this.spec ? ' class="task-list-item"' : "";
      const h = this.o.elementHook?.("li", textContent(item));
      if (h === "drop") return "";
      if (h) liAttrs = addClass(liAttrs, h.addClass, this);
      return `<li${liAttrs}>${inner}</li>`;
    });
    return `<${tag}${attrs}>\n${items.join("\n")}\n</${tag}>`;
  }

  code(n: MdNode): string {
    const value = n.value ?? "";
    const lang = n.lang ?? "";
    if (this.o.highlight && !this.spec) {
      const h = this.o.highlight(value, lang || "plaintext", n.meta ?? null);
      if (h !== undefined) return h;
    }
    const cls = lang ? ` class="language-${this.attr(lang)}"` : "";
    return `<pre><code${cls}>${this.text(value ? value + "\n" : "")}</code></pre>`;
  }

  table(n: MdNode): string {
    const rows = n.children ?? [];
    const align = n.align ?? [];
    const row = (r: MdNode, tag: "th" | "td") =>
      "<tr>\n" +
      (r.children ?? [])
        .map((c, i) => {
          const a = align[i];
          const attrs = a ? ` align="${a}"` : "";
          return `<${tag}${attrs}>${this.inlines(c.children ?? [])}</${tag}>`;
        })
        .join("\n") +
      "\n</tr>";
    let out = "<table>\n<thead>\n" + row(rows[0], "th") + "\n</thead>";
    if (rows.length > 1) out += "\n<tbody>\n" + rows.slice(1).map((r) => row(r, "td")).join("\n") + "\n</tbody>";
    return out + "\n</table>";
  }

  raw(html: string, block: boolean, node?: MdNode): string {
    if (this.o.rawHtml === "trusted") return html;
    if (this.o.rawHtml === "escape") return block ? `<p>${this.text(html)}</p>` : this.text(html);
    const r = sanitizeHtml(html, { profile: this.o.htmlProfile });
    for (const w of r.removed) this.o.warn?.(`${REMOVED_HTML} ${w}`, node);
    return r.html;
  }

  // ---------- inlines ----------
  inlines(nodes: MdNode[]): string {
    if (this.o.rawHtml === "sanitize" && nodes.some((n) => n.type === "html")) return this.inlinesWithHtml(nodes);
    return nodes.map((n) => this.inline(n)).join("");
  }

  /**
   * Inline raw HTML is sanitized as one fragment so `<kbd>x</kbd>` keeps its pairing. The rendered
   * Markdown nodes between the raw pieces travel through the sanitizer as slots: a random marker per
   * call, substituted by the sanitizer itself and only in text positions (never in an attribute), and
   * each at most once. If anything is off, the raw HTML is shown as text instead.
   */
  inlinesWithHtml(nodes: MdNode[]): string {
    const marker = randomMarker();
    const pieces: string[] = [];
    let html = "";
    nodes.forEach((n) => {
      if (n.type === "html") html += n.value ?? "";
      else {
        pieces.push(this.inline(n));
        html += `${marker}${pieces.length - 1}${marker}`;
      }
    });
    const r = sanitizeHtml(html, { slots: { marker, pieces }, profile: this.o.htmlProfile });
    if (r.slotUses!.some((u) => u > 1) || r.html.includes(marker)) {
      this.o.warn?.(`${REMOVED_HTML} inline HTML that could not be combined safely with the surrounding text (it is shown as text)`);
      return nodes.map((n) => (n.type === "html" ? this.text(n.value ?? "") : this.inline(n))).join("");
    }
    for (const w of r.removed) this.o.warn?.(`${REMOVED_HTML} ${w}`);
    return r.html;
  }

  inline(n: MdNode): string {
    switch (n.type) {
      case "text":
        return this.text(n.value ?? "");
      case "emphasis":
        return `<em>${this.inlines(n.children ?? [])}</em>`;
      case "strong":
        return `<strong>${this.inlines(n.children ?? [])}</strong>`;
      case "delete":
        return `<del>${this.inlines(n.children ?? [])}</del>`;
      case "inlineCode":
        return `<code>${this.text(n.value ?? "")}</code>`;
      case "inlineMath":
        return this.o.math ? this.o.math(n.value ?? "", false) : `<code class="math math-inline">${this.text(n.value ?? "")}</code>`;
      case "break":
        return this.void("br") + "\n";
      case "html":
        return this.raw(n.value ?? "", false);
      case "link":
      case "linkReference": {
        const t = n.title ? ` title="${this.attr(n.title)}"` : "";
        const u = this.url(n.url ?? "", "href");
        const href = u === null ? "" : ` href="${this.attr(u)}"`;
        return `<a${href}${t}>${this.inlines(n.children ?? [])}</a>`;
      }
      case "image":
      case "imageReference": {
        const t = n.title ? ` title="${this.attr(n.title)}"` : "";
        const u = this.url(n.url ?? "", "src");
        const info = u !== null && !this.spec && this.o.image ? this.o.image(u) : undefined;
        if (info) {
          let extra = "";
          if (info.width && info.height) extra += ` width="${info.width}" height="${info.height}"`;
          if (info.srcset) extra += ` srcset="${this.attr(info.srcset)}" sizes="${this.attr(this.sizes ?? DEFAULT_SIZES)}"`;
          return this.void("img", ` src="${this.attr(info.src ?? u!)}" alt="${this.attr(n.alt ?? "")}"${t}${extra} decoding="async"`);
        }
        const src = u === null ? "" : ` src="${this.attr(u)}"`;
        return this.void("img", `${src} alt="${this.attr(n.alt ?? "")}"${t}`);
      }
      case "footnoteReference":
        return this.footnoteRef(n);
      default:
        this.o.warn?.(`Unknown inline node "${n.type}"`, n);
        return this.text(n.value ?? "");
    }
  }

  footnoteRef(n: MdNode): string {
    const id = n.identifier!;
    if (!this.footnoteDefs.has(id)) return this.text(`[^${n.label}]`);
    let idx = this.footnoteOrder.indexOf(id);
    if (idx === -1) {
      this.footnoteOrder.push(id);
      idx = this.footnoteOrder.length - 1;
    }
    const count = (this.footnoteRefCount.get(id) ?? 0) + 1;
    this.footnoteRefCount.set(id, count);
    const safe = normalizeURI(id.toLowerCase());
    const refId = `user-content-fnref-${safe}${count > 1 ? "-" + count : ""}`;
    return `<sup><a href="#user-content-fn-${this.attr(safe)}" id="${this.attr(refId)}" data-footnote-ref aria-describedby="footnote-label">${idx + 1}</a></sup>`;
  }

  footnoteSection(): string {
    const items = this.footnoteOrder.map((id) => {
      const def = this.footnoteDefs.get(id)!;
      const safe = normalizeURI(id.toLowerCase());
      const refs = this.footnoteRefCount.get(id) ?? 1;
      const backrefs: string[] = [];
      for (let k = 1; k <= refs; k++) {
        const ref = `user-content-fnref-${safe}${k > 1 ? "-" + k : ""}`;
        backrefs.push(
          `<a href="#${this.attr(ref)}" data-footnote-backref="" aria-label="Back to reference ${idx(this, id)}${k > 1 ? "-" + k : ""}" class="data-footnote-backref">↩${k > 1 ? `<sup>${k}</sup>` : ""}</a>`,
        );
      }
      const back = backrefs.join(" ");
      let inner = this.blocks(def.children ?? []);
      if (/<\/p>$/.test(inner)) inner = inner.replace(/<\/p>$/, " " + back + "</p>");
      else inner = inner + (inner ? "\n" : "") + back;
      return `<li id="user-content-fn-${this.attr(safe)}">\n${inner}\n</li>`;
    });
    return `<section data-footnotes class="footnotes"><h2 class="sr-only" id="footnote-label">Footnotes</h2>\n<ol>\n${items.join("\n")}\n</ol>\n</section>`;
  }
}

function idx(r: HtmlRenderer, id: string) {
  return r.footnoteOrder.indexOf(id) + 1;
}

function addClass(attrs: string, cls: string, r: HtmlRenderer): string {
  const m = / class="([^"]*)"/.exec(attrs);
  if (m) return attrs.replace(m[0], ` class="${m[1]} ${r.attr(cls)}"`);
  return attrs + ` class="${r.attr(cls)}"`;
}

/** 128 random bits as lowercase hex, wrapped in letters: passes through the sanitizer unchanged. */
function randomMarker(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  let h = "";
  for (const x of b) h += x.toString(16).padStart(2, "0");
  return `ssm${h}z`;
}
