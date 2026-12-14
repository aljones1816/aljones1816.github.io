/**
 * Frontmatter fields per collection, mirroring the zod schemas in src/content.config.ts.
 * The inspector renders these; validateFields() produces the messages it shows and the publish
 * checklist blocks on. Keep in step with content.config.ts (test/collections.test.ts checks the
 * key lists against that file).
 */
import type { Collection } from "../api/types.ts";
import { pageSlugError, unsafeFrontmatterUrls } from "@survey-studio/render";

/** Values the frontmatter parser in @survey-studio/render returns. */
export type YamlValue = string | number | boolean | null | YamlValue[] | { [k: string]: YamlValue };

export type FieldKind = "text" | "textarea" | "date" | "tags" | "boolean" | "enum" | "number" | "links";

export interface FieldDef {
  key: string;
  label: string;
  kind: FieldKind;
  required?: boolean;
  options?: readonly string[];
  hint?: string;
  /** Shown in the canvas (title, description) rather than only in the inspector. */
  canvas?: boolean;
  /** Fields edited only in source mode (nested structures). */
  sourceOnly?: boolean;
}

export interface CollectionDef {
  id: Collection;
  label: string;
  singular: string;
  dir: string;
  urlPrefix: string;
  icon: string;
  fields: FieldDef[];
}

const title: FieldDef = { key: "title", label: "Title", kind: "text", required: true, canvas: true };
const description: FieldDef = { key: "description", label: "Description", kind: "textarea", required: true, canvas: true, hint: "The deck under the title, and the summary in lists and feeds." };
const tags: FieldDef = { key: "tags", label: "Tags", kind: "tags", hint: "Lowercase words; press Enter or comma to add." };
const draft: FieldDef = { key: "draft", label: "Hidden on the public site", kind: "boolean", hint: "Sets draft: true. The studio will not publish a file marked as a draft: the repository is public, so a hidden file would still be readable there. To take a page down, use Unpublish." };
const links: FieldDef = { key: "links", label: "Links", kind: "links", sourceOnly: true, hint: "Label and URL pairs. Edit in source mode." };

export const COLLECTIONS: Record<Collection, CollectionDef> = {
  notes: {
    id: "notes",
    label: "Notes",
    singular: "Note",
    dir: "src/content/notes",
    urlPrefix: "/notes/",
    icon: "notes",
    fields: [
      title,
      description,
      { key: "date", label: "Published", kind: "date", required: true, hint: "The date shown on the note." },
      { key: "updated", label: "Updated", kind: "date" },
      tags,
      { key: "readingTime", label: "Reading time", kind: "text", hint: "Optional override, e.g. “6 min”. Otherwise estimated." },
      draft,
    ],
  },
  projects: {
    id: "projects",
    label: "Projects",
    singular: "Project",
    dir: "src/content/projects",
    urlPrefix: "/projects/",
    icon: "projects",
    fields: [
      title,
      { ...description, hint: "One line, shown on cards and as the page deck." },
      { key: "summary", label: "Summary", kind: "textarea", hint: "Longer framing sentence for the project page." },
      { key: "category", label: "Category", kind: "text", required: true },
      { key: "status", label: "Status", kind: "enum", required: true, options: ["active", "paused", "complete", "archived"] },
      { key: "featured", label: "Featured on the homepage", kind: "boolean" },
      { key: "published", label: "Listed on the public site", kind: "boolean" },
      { key: "order", label: "Order", kind: "number", hint: "Lower numbers come first." },
      { key: "theme", label: "Colour field", kind: "enum", options: ["ink", "oxide", "fog"] },
      { key: "artwork", label: "Artwork", kind: "enum", options: ["rings", "bench", "grid"] },
      { key: "needsContent", label: "Write-up still to come", kind: "boolean" },
      links,
    ],
  },
  workbench: {
    id: "workbench",
    label: "Workbench",
    singular: "Workbench entry",
    dir: "src/content/workbench",
    urlPrefix: "/workbench/#",
    icon: "workbench",
    fields: [
      title,
      description,
      { key: "date", label: "Date", kind: "date", required: true },
      { key: "status", label: "Status", kind: "enum", required: true, options: ["idea", "in progress", "paused", "abandoned", "done"] },
      tags,
      links,
      draft,
    ],
  },
  pages: {
    id: "pages",
    label: "Pages",
    singular: "Page",
    dir: "src/content/pages",
    urlPrefix: "/",
    icon: "pages",
    fields: [
      title,
      description,
      { key: "updated", label: "Updated", kind: "date" },
      draft,
      { key: "hero", label: "Hero", kind: "text", sourceOnly: true, hint: "home.md only. Nested; edit in source mode." },
      { key: "selectedWork", label: "Selected work", kind: "text", sourceOnly: true },
      { key: "away", label: "Away from the keyboard", kind: "text", sourceOnly: true },
      { key: "currently", label: "Currently", kind: "text", sourceOnly: true },
    ],
  },
};

export const COLLECTION_ORDER: Collection[] = ["notes", "projects", "workbench", "pages"];

export interface FieldIssue {
  field: string;
  level: "error" | "warning";
  message: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function validDate(s: string) {
  if (!ISO_DATE.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Messages for one document's frontmatter, phrased for the author. */
export function validateFields(collection: Collection, data: Record<string, YamlValue>, ctx: { slug: string; slugTaken?: boolean; published?: boolean; publishedSlug?: string } = { slug: "" }): FieldIssue[] {
  const out: FieldIssue[] = [];
  const def = COLLECTIONS[collection];
  for (const f of def.fields) {
    const v = data[f.key];
    const empty = v === undefined || v === null || (typeof v === "string" && v.trim() === "");
    if (f.required && empty) {
      out.push({ field: f.key, level: "error", message: `${f.label} is required.` });
      continue;
    }
    if (empty) continue;
    switch (f.kind) {
      case "date":
        if (typeof v !== "string" || !validDate(v)) out.push({ field: f.key, level: "error", message: `${f.label} must be a date written YYYY-MM-DD.` });
        break;
      case "enum":
        if (!f.options!.includes(String(v))) out.push({ field: f.key, level: "error", message: `${f.label} must be one of: ${f.options!.join(", ")}.` });
        break;
      case "boolean":
        if (typeof v !== "boolean") out.push({ field: f.key, level: "error", message: `${f.label} must be true or false.` });
        break;
      case "number":
        if (typeof v !== "number") out.push({ field: f.key, level: "error", message: `${f.label} must be a number.` });
        break;
      case "tags":
        if (!Array.isArray(v)) out.push({ field: f.key, level: "error", message: `${f.label} must be a list.` });
        else if (v.some((t) => typeof t !== "string" || t !== t.toLowerCase().trim())) out.push({ field: f.key, level: "warning", message: "Tags are usually lowercase, without surrounding spaces." });
        break;
    }
  }
  if (typeof data.date === "string" && typeof data.updated === "string" && validDate(data.date) && validDate(data.updated) && data.updated < data.date) {
    out.push({ field: "updated", level: "warning", message: "Updated is earlier than the published date." });
  }
  // SEC-04: the site renders frontmatter URLs as href/src verbatim. Same rule as content.config.ts.
  for (const u of unsafeFrontmatterUrls(data)) {
    out.push({ field: u.path.split(/[.[]/)[0], level: "error", message: `The link ${u.path} must start with https://, http://, mailto:, / or # (got "${u.value.slice(0, 60)}").` });
  }
  const pageSlug = collection === "pages" && ctx.slug ? pageSlugError(ctx.slug, ctx.published ? ctx.publishedSlug : undefined) : null;
  if (!ctx.slug) out.push({ field: "slug", level: "error", message: "Slug is required." });
  else if (pageSlug) out.push({ field: "slug", level: "error", message: pageSlug });
  else if (!SLUG_RE.test(ctx.slug)) out.push({ field: "slug", level: "error", message: "Use lowercase letters, numbers and single hyphens." });
  else if (ctx.slugTaken) out.push({ field: "slug", level: "error", message: `Another ${def.singular.toLowerCase()} already uses this slug.` });
  else if (ctx.published && ctx.publishedSlug && ctx.publishedSlug !== ctx.slug) out.push({ field: "slug", level: "warning", message: `The public URL changes from ${def.urlPrefix}${ctx.publishedSlug}. A redirect will be added.` });
  return out;
}
