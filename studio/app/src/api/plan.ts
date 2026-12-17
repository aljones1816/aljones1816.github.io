/**
 * Publish checks and the publish plan (diff summary), computed in the browser. Shared by the
 * Worker client and the fake: validation and rendering never run in the Worker (10 ms CPU).
 */
import { MEDIA_URL_RE, parseDocument, privateText, splitFrontmatter, validate, type MdNode, type Resolvers } from "@survey-studio/render";
import { COLLECTIONS, validateFields } from "../lib/collections.ts";
import { blockDelta, diffLines, hunks } from "../lib/diff.ts";
import { wordCount } from "../lib/text.ts";
import type { DocStatus, DocSummary, PublishCheck, PublishPlan, StudioDocument } from "./types.ts";

type PlanDoc = Pick<StudioDocument, "source" | "collection" | "slug" | "id" | "publishedSource">;

/** Where a document appears on the public site. Workbench entries are anchors on one page. */
export function publicUrl(d: Pick<StudioDocument, "collection" | "slug">): string {
  const prefix = COLLECTIONS[d.collection].urlPrefix;
  return `https://alanjones.dev${prefix}${d.slug}${prefix.endsWith("#") ? "" : "/"}`;
}

export function statusOf(d: Pick<StudioDocument, "source" | "publishedSource">): DocStatus {
  return d.publishedSource === null ? "draft" : d.source === d.publishedSource ? "published" : "changed";
}

export function publishChecks(doc: PlanDoc, others: Pick<DocSummary, "id" | "collection" | "slug">[], resolvers: Resolvers): PublishCheck[] {
  const parsed = parseDocument(doc.source);
  const out: PublishCheck[] = [];
  const taken = others.some((d) => d.id !== doc.id && d.collection === doc.collection && d.slug === doc.slug);
  for (const i of validateFields(doc.collection, parsed.data, { slug: doc.slug, slugTaken: taken })) out.push({ level: i.level, message: i.message, where: "frontmatter", field: i.field });
  for (const d of validate(doc.source, resolvers, { htmlProfile: doc.collection === "pages" ? "pages" : "default" })) {
    const isFm = d.message.startsWith("Frontmatter");
    out.push({ ...d, where: isFm ? "frontmatter" : "body" });
  }
  // The Worker refuses these too (src/publish.ts); say so here, before anything is sent.
  if (doc.collection === "projects" ? parsed.data.published === false : parsed.data.draft === true) {
    const field = doc.collection === "projects" ? "published" : "draft";
    out.push({ level: "error", where: "frontmatter", field, message: doc.collection === "projects" ? "“Listed on the public site” is off (published: false), so publishing would change nothing. Turn it on, or keep this as a draft." : "“Hidden on the public site” is on (draft: true), so publishing would change nothing. Turn it off, or use Unpublish to take the page down." });
  }
  // Images from the media library: alt text is required (not just advised), and the image must be
  // in the library with its files uploaded.
  walk(parsed.tree, (n) => {
    if (n.type !== "image" || !n.url || !MEDIA_URL_RE.test(n.url)) return;
    const line = n.pos ? n.pos[0] + 1 + parsed.bodyLineOffset : undefined;
    if (!(n.alt ?? "").trim()) {
      for (let i = out.length - 1; i >= 0; i--) if (out[i].level === "warning" && out[i].line === line && /alt/i.test(out[i].message)) out.splice(i, 1);
      out.push({ level: "error", message: `An image from the media library (${n.url}) has no alt text. Describe it for people who cannot see it.`, where: "body", line });
    }
    if (resolvers.media && !resolvers.media(n.url)) out.push({ level: "error", message: `The image ${n.url} is not in the media library, or has not finished uploading.`, where: "body", line });
  });
  // Alt text everywhere, including bare images outside components.
  const seen = new Set(out.map((c) => c.line));
  walk(parsed.tree, (n) => {
    if ((n.type === "image" || n.type === "imageReference") && !(n.alt ?? "").trim()) {
      const line = n.pos ? n.pos[0] + 1 + parsed.bodyLineOffset : undefined;
      if (!out.some((c) => /alt/i.test(c.message) && c.line === line) && !seen.has(line)) out.push({ level: "warning", message: `Image ${n.url ?? ""} has no alt text.`, where: "body", line });
    }
  });
  // SEC-05: the site leaves these out. The Markdown is no longer public anywhere (it stays in the
  // studio; the site build reads it privately), so this is a reminder of what is left in, not a leak.
  for (const p of privateText(doc.source)) {
    const what = p.kind === "comment" ? "An HTML comment" : "A [Draft…] placeholder";
    out.push({ level: "warning", where: "body", line: p.line, message: `${what} on line ${p.line} is left out of the public page (it stays in the studio): ${p.text}` });
  }
  if (!splitFrontmatter(doc.source).body.trim()) out.push({ level: "warning", message: "The body is empty.", where: "body" });
  return out;
}

export function publishPlan(doc: PlanDoc, checks: PublishCheck[]): PublishPlan {
  const before = doc.publishedSource ?? "";
  const a = parseDocument(before);
  const b = parseDocument(doc.source);
  const keys = [...new Set([...Object.keys(a.data), ...Object.keys(b.data)])];
  const fmt = (v: unknown) => (v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v));
  const fields = keys.filter((k) => fmt(a.data[k]) !== fmt(b.data[k])).map((k) => ({ key: k, before: fmt(a.data[k]), after: fmt(b.data[k]) }));
  const delta = blockDelta(a.body, b.body);
  const def = COLLECTIONS[doc.collection];
  return {
    checks,
    blocking: checks.some((c) => c.level === "error"),
    path: `${def.dir}/${doc.slug}.md`,
    url: publicUrl(doc),
    diff: {
      firstPublish: doc.publishedSource === null,
      blocksAdded: delta.added,
      blocksRemoved: delta.removed,
      blocksChanged: delta.changed,
      wordsBefore: doc.publishedSource ? wordCount(before) : 0,
      wordsAfter: wordCount(doc.source),
      fields: doc.publishedSource ? fields : [],
      hunks: hunks(diffLines(a.body.split("\n"), b.body.split("\n")), 1),
    },
  };
}

function walk(n: MdNode, f: (n: MdNode) => void) {
  f(n);
  for (const c of n.children ?? []) walk(c, f);
}
