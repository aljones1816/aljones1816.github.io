/**
 * Whole-document parsing and validation. No KaTeX and no HTML output, so the Worker can import
 * this as its publish gate without bundling the renderer's optional pieces.
 */
import type { MdNode } from "./ast.ts";
import { parseBlocks } from "./block.ts";
import { validateDirectives, type Diagnostic, type Resolvers } from "./components.ts";
import { parseFrontmatter, splitFrontmatter, type YamlValue } from "./frontmatter.ts";
import { sanitizeHtml, type HtmlProfile } from "./sanitize.ts";
import { REMOVED_HTML } from "./html.ts";

export interface ParsedDocument {
  frontmatter: string | null;
  data: Record<string, YamlValue>;
  frontmatterErrors: string[];
  body: string;
  bodyLineOffset: number;
  tree: MdNode;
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

export interface ValidateOptions {
  /** Raw-HTML allowlist the site applies to this document ("pages" for the pages collection). */
  htmlProfile?: HtmlProfile;
}

function walk(n: MdNode, f: (n: MdNode) => void) {
  f(n);
  for (const c of n.children ?? []) walk(c, f);
}

/**
 * Everything that should block publishing (errors) or be shown to the author (warnings). Raw
 * HTML the site would remove is an error: the source is published verbatim, so the author should
 * see exactly what the page will show (SEC-03).
 */
export function validate(source: string, resolvers: Resolvers = {}, opts: ValidateOptions = {}): Diagnostic[] {
  const doc = parseDocument(source);
  const out: Diagnostic[] = doc.frontmatterErrors.map((m) => ({ level: "error" as const, message: `Frontmatter: ${m}` }));
  const body: Diagnostic[] = [...validateDirectives(doc.tree, resolvers)];
  walk(doc.tree, (n) => {
    if (n.type === "html") {
      const r = sanitizeHtml(n.value ?? "", { profile: opts.htmlProfile });
      for (const w of r.removed) body.push({ level: "error", message: `${REMOVED_HTML} ${w}`, line: n.pos ? n.pos[0] + 1 : undefined });
    }
  });
  for (const d of body) if (d.line !== undefined) d.line += doc.bodyLineOffset;
  return [...out, ...body];
}
