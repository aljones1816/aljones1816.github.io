/**
 * Astro 7 `markdown.processor` adapter. Replaces the Sätteri processor so the public build and
 * the studio preview run the *same* renderer:
 *
 *   // astro.config.mjs
 *   import { studioMarkdown } from "./studio/packages/render/src/astro.ts";
 *   markdown: { processor: studioMarkdown({ drafts: { show: SHOW_DRAFTS }, resolvers }), shikiConfig: {…} }
 *
 * Highlighting reuses Astro's own Shiki helper (already installed with Astro), with the site's
 * `shikiConfig`, so code blocks are byte-identical to what Sätteri produced. No new dependency.
 */
import { renderMarkdown, type Resolvers } from "./index.ts";

interface SharedOptions {
  syntaxHighlight?: false | "shiki" | "prism" | { type?: string; excludeLangs?: string[] };
  shikiConfig?: {
    langs?: unknown[];
    theme?: unknown;
    themes?: Record<string, unknown>;
    langAlias?: Record<string, string>;
    wrap?: boolean | null;
    defaultColor?: string | false;
    transformers?: unknown[];
  };
  smartypants?: boolean | object;
}

interface ShikiHelper {
  codeToHtml(code: string, lang: string, options: object): Promise<string>;
}

export interface StudioMarkdownOptions {
  drafts?: { show: boolean };
  resolvers?: Resolvers;
  /**
   * Fail the build on error-level diagnostics (an invalid component attribute, raw HTML the
   * sanitizer removed, a math error…). Default: on everywhere except `astro dev`
   * (NODE_ENV "development"), so a document the studio would refuse can never ship by
   * another route, such as a direct commit (REVIEW_SECURITY backstop).
   */
  failOnError?: boolean;
  /**
   * A digest of the data behind `resolvers`. Not used by the renderer: it only makes the processor
   * options (and so Astro's Markdown cache key) change when the lookups would return something else.
   */
  resolverDigest?: string;
}

function defaultFailOnError(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.NODE_ENV !== "development";
}

export function studioMarkdown(opts: StudioMarkdownOptions = {}) {
  const processor = {
    name: "survey-studio",
    options: { ...opts },
    async createRenderer(shared: SharedOptions = {}) {
      const sh = shared.syntaxHighlight;
      const type = typeof sh === "string" ? sh : sh ? (sh.type ?? "shiki") : sh === false ? undefined : "shiki";
      const excludeLangs = (typeof sh === "object" && sh && sh.excludeLangs) || ["math"];
      let highlight: ((code: string, lang: string, meta: string | null) => Promise<string>) | undefined;
      if (type === "shiki") {
        // @ts-ignore — resolved from the site's node_modules (a dependency of astro itself)
        const { createShikiHighlighter } = (await import("@astrojs/internal-helpers/shiki")) as {
          createShikiHighlighter: (o: object) => Promise<ShikiHelper>;
        };
        const cfg = shared.shikiConfig ?? {};
        const hl = await createShikiHighlighter({ langs: cfg.langs, theme: cfg.theme, themes: cfg.themes, langAlias: cfg.langAlias });
        highlight = (code, lang, meta) =>
          hl.codeToHtml(code, lang, { meta: meta ?? undefined, wrap: cfg.wrap, defaultColor: cfg.defaultColor, transformers: cfg.transformers });
      }
      return {
        async render(content: string, renderOpts?: { frontmatter?: Record<string, unknown>; collection?: string | { name?: string }; fileURL?: URL | string }) {
          // Collection metadata is only populated under an experimental Astro flag, so fall back
          // to the entry's path (src/content/<collection>/…).
          const c = renderOpts?.collection;
          const path = renderOpts?.fileURL ? String(renderOpts.fileURL) : "";
          const collection = (typeof c === "string" ? c : c?.name) ?? /\/src\/content\/([^/]+)\//.exec(path)?.[1];
          const result = await renderMarkdown(content, {
            smart: shared.smartypants !== false,
            highlight,
            excludeLangs,
            drafts: processor.options.drafts,
            resolvers: processor.options.resolvers,
            // Every collection is sanitized. Pages get the narrow "pages" profile (colour swatches).
            rawHtml: "sanitize",
            htmlProfile: collection === "pages" ? "pages" : "default",
          });
          const errors = result.diagnostics.filter((d) => d.level === "error").map((d) => `${d.message}${d.line ? ` (line ${d.line})` : ""}`);
          const where = path ? path.replace(/^.*\/src\/content\//, "src/content/") : "a Markdown document";
          for (const e of errors) console.warn(`[survey-studio] ${where}: ${e}`);
          if (errors.length && (processor.options.failOnError ?? defaultFailOnError())) {
            throw new Error(`[survey-studio] ${where} has ${errors.length} renderer error(s):\n  ${errors.join("\n  ")}`);
          }
          return {
            code: result.html,
            metadata: {
              headings: result.headings,
              localImagePaths: [],
              remoteImagePaths: [],
              // `hasMath` reaches pages as `remarkPluginFrontmatter.hasMath` (Astro's render()), so a
              // page loads the KaTeX stylesheet only when its Markdown contains math.
              frontmatter: result.html.includes('class="katex') ? { ...(renderOpts?.frontmatter ?? {}), hasMath: true } : (renderOpts?.frontmatter ?? {}),
            },
          };
        },
      };
    },
  };
  return processor;
}
