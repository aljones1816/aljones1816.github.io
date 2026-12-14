/**
 * @survey-studio/render — the canonical document format and the shared renderer.
 *
 *   parseDocument(source)        → { frontmatter, tree }        (structure, for editors)
 *   normalize(source)            → canonical Markdown (deterministic, idempotent)
 *   validate(source, resolvers)  → diagnostics (publish is blocked on any "error")
 *   renderMarkdown(body, opts)   → { html, headings, diagnostics }  (browser, Node, Workers)
 *
 * Zero runtime dependencies. KaTeX is imported lazily and only when a document contains math.
 * Syntax highlighting is injected (`opts.highlight`) so the public build can reuse Astro's own
 * Shiki instance and the studio can lazy-load Shiki for previews.
 */
import type { MdNode } from "./ast.ts";
import { parseBlocks } from "./block.ts";
import { serialize, type SerializeOptions } from "./serialize.ts";
import { HtmlRenderer } from "./html.ts";
import { renderDirective, validateDirectives, type Diagnostic, type Resolvers } from "./components.ts";
import { joinFrontmatter, parseFrontmatter, splitFrontmatter, type YamlValue } from "./frontmatter.ts";
import { Slugger } from "./slug.ts";
import { sanitizeHtml } from "./sanitize.ts";

export type { MdNode, Attr } from "./ast.ts";
export type { Diagnostic, Resolvers, MediaInfo } from "./components.ts";
export { SIZES } from "./components.ts";
export { siteResolvers, mediaRefs, parseMediaUrl, MEDIA_URL_RE, type SiteEntry, type TerrainEntry, type MediaManifest, type SiteResolverInput } from "./resolvers.ts";
export { COMPONENTS, COMPONENT_MAP, imageParagraph } from "./components.ts";
export { serialize, serializeBlock, serializeInlines, serializeAttributes } from "./serialize.ts";
export { parseBlocks, parseDirectiveHead } from "./block.ts";
export { parseInlines } from "./inline.ts";
export { splitFrontmatter, joinFrontmatter, parseFrontmatter, setFrontmatterField } from "./frontmatter.ts";
export { sanitizeHtml, safeUrl } from "./sanitize.ts";
export { slug, Slugger } from "./slug.ts";
export { textContent, attr } from "./ast.ts";

export interface ParsedDocument {
  frontmatter: string | null;
  data: Record<string, YamlValue>;
  frontmatterErrors: string[];
  body: string;
  bodyLineOffset: number;
  tree: MdNode;
}

export function parseMarkdown(body: string): MdNode {
  return parseBlocks(body).tree;
}

export function parseDocument(source: string): ParsedDocument {
  const fm = splitFrontmatter(source);
  const parsed = fm.raw !== null ? parseFrontmatter(fm.raw) : { data: {}, errors: [] };
  return {
    frontmatter: fm.raw,
    data: parsed.data,
    frontmatterErrors: parsed.errors,
    body: fm.body,
    bodyLineOffset: fm.bodyLineOffset,
    tree: parseBlocks(fm.body).tree,
  };
}

/** Canonical form of a whole document (frontmatter kept byte-for-byte). */
export function normalize(source: string, opts?: SerializeOptions): string {
  const fm = splitFrontmatter(source);
  // Blank lines between the frontmatter and the first block are kept as written.
  const lead = /^\n*/.exec(fm.body)![0];
  return joinFrontmatter(fm.raw, lead + serialize(parseBlocks(fm.body).tree, opts));
}

export interface Heading {
  depth: number;
  slug: string;
  text: string;
}

export interface RenderOptions {
  /** Smart quotes, dashes and ellipses (Astro's default). Default true. */
  smart?: boolean;
  /** Returns a complete `<pre>…</pre>` for a code block, or undefined for the plain fallback. */
  highlight?: (code: string, lang: string, meta: string | null) => string | undefined | Promise<string | undefined>;
  /** Languages never sent to the highlighter (Astro default: ["math"]). */
  excludeLangs?: string[];
  /** Render `$$` math with KaTeX (lazy-loaded). Default true. */
  math?: boolean;
  /** `[Draft…]` placeholders: show (class "draft") or drop. Omit to leave them as plain text. */
  drafts?: { show: boolean };
  resolvers?: Resolvers;
  /** Raw HTML policy. Default "sanitize". "trusted" is only for hand-written repository content. */
  rawHtml?: "sanitize" | "escape" | "trusted";
  /** Add GitHub-style ids to headings. Default true. */
  headingIds?: boolean;
}

export interface RenderResult {
  html: string;
  headings: Heading[];
  diagnostics: Diagnostic[];
}

const DRAFT_PATTERN = /^\s*\[Draft\b/i;

function walk(n: MdNode, f: (n: MdNode) => void) {
  f(n);
  for (const c of n.children ?? []) walk(c, f);
}

function codeTitle(meta: string | null | undefined): string | null {
  if (!meta) return null;
  const m = /(?:^|\s)title=(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(meta);
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

type Katex = { renderToString: (tex: string, o: object) => string };
let katexPromise: Promise<Katex> | undefined;
async function loadKatex(): Promise<Katex> {
  katexPromise ??= import("katex").then((m) => ((m as { default?: Katex }).default ?? (m as unknown as Katex)));
  return katexPromise;
}

export async function renderMarkdown(body: string, opts: RenderOptions = {}): Promise<RenderResult> {
  const tree = parseBlocks(body, { smart: opts.smart !== false }).tree;
  // Pre-compute async pieces (highlighting, KaTeX) so the render itself is synchronous.
  const highlighted = new Map<string, string | undefined>();
  let hasMath = false;
  const jobs: Promise<void>[] = [];
  const exclude = opts.excludeLangs ?? ["math"];
  walk(tree, (n) => {
    if (n.type === "math" || n.type === "inlineMath") hasMath = true;
    if (n.type === "code" && opts.highlight) {
      const lang = n.lang || "plaintext";
      if (exclude.includes(lang)) return;
      const key = lang + "\u0000" + (n.meta ?? "") + "\u0000" + (n.value ?? "");
      if (highlighted.has(key)) return;
      highlighted.set(key, undefined);
      jobs.push(Promise.resolve(opts.highlight(n.value ?? "", lang, n.meta ?? null)).then((h) => void highlighted.set(key, h)));
    }
  });
  const katex = hasMath && opts.math !== false ? await loadKatex() : undefined;
  await Promise.all(jobs);
  return renderTree(tree, opts, highlighted, katex);
}

function renderTree(tree: MdNode, opts: RenderOptions, highlighted: Map<string, string | undefined>, katex?: Katex): RenderResult {
  const diagnostics: Diagnostic[] = validateDirectives(tree, opts.resolvers);
  const headings: Heading[] = [];
  const slugger = new Slugger();
  let ids = 0;
  const exclude = opts.excludeLangs ?? ["math"];
  const r = new HtmlRenderer({
    dialect: "site",
    rawHtml: opts.rawHtml ?? "sanitize",
    warn: (message, node) => diagnostics.push({ level: message.startsWith("Unsupported directive") ? "error" : "warning", message, line: node?.pos ? node.pos[0] + 1 : undefined }),
    image: opts.resolvers?.media,
    directive: (node, rr) => renderDirective(node, rr, { resolvers: opts.resolvers ?? {}, nextId: (p) => `${p}-${++ids}` }),
    highlight: (code, lang, meta) => {
      let pre: string | undefined;
      if (!exclude.includes(lang)) pre = highlighted.get(lang + "\u0000" + (meta ?? "") + "\u0000" + code);
      const title = codeTitle(meta);
      if (!title) return pre;
      pre ??= `<pre><code${lang && lang !== "plaintext" ? ` class="language-${lang.replace(/"/g, "&quot;")}"` : ""}>${(code ? code + "\n" : "").replace(/&/g, "&amp;").replace(/</g, "&lt;")}</code></pre>`;
      return `<figure class="code-figure">\n<figcaption class="code-figure__name">${title.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</figcaption>\n${pre}\n</figure>`;
    },
    math: katex
      ? (tex, display) => {
          let out: string;
          try {
            out = katex.renderToString(tex, { displayMode: display, output: "htmlAndMathml", throwOnError: true, trust: false, strict: "ignore", maxSize: 20, maxExpand: 1000 });
          } catch (e) {
            diagnostics.push({ level: "error", message: `Math: ${(e as Error).message}` });
            out = `<code class="math-error">${tex.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</code>`;
          }
          return display ? `<div class="math math-display">${out}</div>` : `<span class="math math-inline">${out}</span>`;
        }
      : undefined,
    slug:
      opts.headingIds === false
        ? undefined
        : (text, depth) => {
            const s = slugger.slug(text);
            headings.push({ depth, slug: s, text });
            return s;
          },
    elementHook: opts.drafts
      ? (tag, text) => {
          if (!["p", "li", "h2", "h3", "h4"].includes(tag) || !DRAFT_PATTERN.test(text)) return undefined;
          return opts.drafts!.show ? { addClass: "draft" } : "drop";
        }
      : undefined,
  });
  const out = r.render(tree);
  // Same as Sätteri / hast-util-to-html output: a trailing newline after a non-empty document.
  const html = out && !out.endsWith("\n") ? out + "\n" : out;
  return { html, headings, diagnostics };
}

/** Everything that should block publishing (errors) or be shown to the author (warnings). */
export function validate(source: string, resolvers: Resolvers = {}): Diagnostic[] {
  const doc = parseDocument(source);
  const out: Diagnostic[] = doc.frontmatterErrors.map((m) => ({ level: "error" as const, message: `Frontmatter: ${m}` }));
  out.push(...validateDirectives(doc.tree, resolvers));
  walk(doc.tree, (n) => {
    if (n.type === "html") {
      const r = sanitizeHtml(n.value ?? "");
      for (const w of r.removed) out.push({ level: "warning", message: `Raw HTML not rendered: ${w}`, line: n.pos ? n.pos[0] + 1 + doc.bodyLineOffset : undefined });
    }
  });
  for (const d of out) if (d.line !== undefined && doc.bodyLineOffset && !d.message.startsWith("Raw")) d.line += doc.bodyLineOffset;
  return out;
}

export { blockSources, createPreserver, canonicalKey, type BlockSource } from "./preserve.ts";
