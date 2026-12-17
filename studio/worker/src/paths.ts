/**
 * Where a document lives on the public site. `contentPath` is the file the site build writes for
 * it (scripts/content.mjs: src/content/<collection>/<slug>.md, as Astro's content collections
 * expect); `urlPath` is its public address (what a redirect points at).
 */
export type Collection = "notes" | "projects" | "workbench" | "pages";

export const contentPath = (collection: Collection, slug: string) => `src/content/${collection}/${slug}.md`;

/** Public URL path of a document, or null for workbench entries (anchors on /workbench/). */
export function urlPath(collection: Collection, slug: string): string | null {
  if (collection === "notes") return `/notes/${slug}/`;
  if (collection === "projects") return `/projects/${slug}/`;
  if (collection === "pages") return slug === "home" ? "/" : `/${slug}/`;
  return null;
}

/** Redirects are keyed by path without a trailing slash (Astro's `redirects` keys). */
export const redirectKey = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
