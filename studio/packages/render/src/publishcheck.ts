/**
 * Publication policy shared by the studio (publish checks in the browser) and the Worker (the
 * server-side gate in prepare and commit). Both run the same code, so what the Publish button
 * allows is exactly what the server accepts (REVIEW_SECURITY SEC-02/03/04).
 */
import type { Resolvers } from "./components.ts";
import { parseDocument, validate } from "./document.ts";
import type { YamlValue } from "./frontmatter.ts";

/**
 * Allowed frontmatter URLs: http(s), mailto, site-relative paths (not `//host`) and fragments.
 * The same rule is in src/content.config.ts, so the site build refuses what the studio refuses.
 */
const SAFE_URL_RE = /^(https?:|mailto:|\/(?!\/)|#)/i;
const URL_KEYS = new Set(["href", "src", "url"]);

export function isSafeFrontmatterUrl(u: string): boolean {
  return SAFE_URL_RE.test(u.trim()) && !/[\x00-\x1f\x7f]/.test(u);
}

/** Every URL-typed frontmatter value (keys href, src, url at any depth) that is not allowed. */
export function unsafeFrontmatterUrls(data: Record<string, YamlValue>): { path: string; value: string }[] {
  const out: { path: string; value: string }[] = [];
  const visit = (v: YamlValue, path: string, key: string) => {
    if (typeof v === "string") {
      if (URL_KEYS.has(key) && !isSafeFrontmatterUrl(v)) out.push({ path, value: v });
    } else if (Array.isArray(v)) v.forEach((x, i) => visit(x, `${path}[${i}]`, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) visit(x, path ? `${path}.${k}` : k, k);
  };
  visit(data, "", "");
  return out;
}

/**
 * Page slugs that collide with a site route. Pages are served at /<slug>/ and renames add a
 * redirect from the old path, so such a slug, or a rename to or from it, would shadow the route
 * or redirect it away. `notes`, `projects` and `workbench` exist as pages (the copy on those index
 * pages): they may be published but never renamed. The rest may not be used at all.
 */
export const RESERVED_PAGE_SLUGS = new Set(["media", "terrain", "rss", "rss-xml", "404", "robots", "sitemap"]);
export const ROUTE_PAGE_SLUGS = new Set(["notes", "projects", "workbench"]);

/** Error message for a page slug or page rename that collides with a route, or null. */
export function pageSlugError(slug: string, publishedSlug?: string | null): string | null {
  if (RESERVED_PAGE_SLUGS.has(slug)) return `The page slug "${slug}" is reserved for a site route. Choose another.`;
  if (publishedSlug && publishedSlug !== slug && (ROUTE_PAGE_SLUGS.has(slug) || ROUTE_PAGE_SLUGS.has(publishedSlug))) {
    return `The "${ROUTE_PAGE_SLUGS.has(slug) ? slug : publishedSlug}" page belongs to the /${ROUTE_PAGE_SLUGS.has(slug) ? slug : publishedSlug}/ route and cannot be renamed to or from; the redirect would hide that route.`;
  }
  return null;
}

export interface PrivateText {
  line: number;
  kind: "comment" | "draft";
  text: string;
}

/**
 * HTML comments and `[Draft…]` placeholders, with 1-based line numbers in the whole source. The
 * site does not show them, but the Markdown is committed verbatim to a public repository
 * (SEC-05). Fenced code blocks are skipped: their content is shown on the page anyway.
 */
export function privateText(source: string): PrivateText[] {
  const out: PrivateText[] = [];
  const lines = source.split("\n");
  let fence: string | null = null;
  let inComment = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!inComment && f) {
      if (fence === null) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^ {0,3}[`~]+\s*$/.test(line)) fence = null;
      continue;
    }
    if (fence !== null) continue;
    let rest = line;
    while (rest) {
      if (inComment) {
        const end = rest.indexOf("-->");
        if (end === -1) break;
        inComment = false;
        rest = rest.slice(end + 3);
        continue;
      }
      const start = rest.indexOf("<!--");
      if (start === -1) break;
      out.push({ line: i + 1, kind: "comment", text: rest.slice(start, start + 80).trim() });
      inComment = true;
      rest = rest.slice(start + 4);
    }
    if (/\[Draft\b/i.test(line)) out.push({ line: i + 1, kind: "draft", text: line.trim().slice(0, 80) });
  }
  return out;
}

/**
 * The server-side gate: errors that make a document unpublishable. Same rules as the studio's
 * publish checks: frontmatter syntax, renderer validation (directive attributes, raw HTML the
 * site would remove), unsafe frontmatter URLs, and reserved page slugs.
 */
export function publishErrors(collection: string, slug: string, source: string, opts: { resolvers?: Resolvers; publishedSlug?: string | null } = {}): string[] {
  const resolvers = opts.resolvers ?? {};
  const errors: string[] = [];
  const doc = parseDocument(source);
  for (const d of validate(source, resolvers, { htmlProfile: collection === "pages" ? "pages" : "default" })) {
    if (d.level === "error") errors.push(d.line ? `${d.message} (line ${d.line})` : d.message);
  }
  for (const u of unsafeFrontmatterUrls(doc.data)) errors.push(`The link ${u.path} ("${u.value.slice(0, 80)}") must start with https://, http://, mailto:, / or #.`);
  const slugError = collection === "pages" ? pageSlugError(slug, opts.publishedSlug) : null;
  if (slugError) errors.push(slugError);
  return errors;
}
