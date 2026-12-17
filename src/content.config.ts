import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

/**
 * Content collections. Every collection lives in src/content/<name>/ as Markdown.
 * Frontmatter is validated here; a typo fails the build with a clear message.
 *
 * Draft rules (see src/lib/content.ts):
 *   notes / workbench / pages: `draft: true` hides the entry in production.
 *   projects: `published: false` hides the entry in production.
 *   Inside any Markdown body, a paragraph or list item starting with "[Draft" is a
 *   placeholder: visible (and loudly styled) in dev, stripped from production builds.
 */

/**
 * URLs from frontmatter are rendered verbatim as href/src, so only http(s), mailto, site-relative
 * paths (not protocol-relative `//host`) and fragments are allowed. The studio checks the same
 * rule before publishing (studio/packages/render/src/publishcheck.ts); this fails the build for
 * anything that reaches the repository another way. (REVIEW_SECURITY SEC-04)
 */
const safeUrl = z
  .string()
  .refine((u) => /^(https?:|mailto:|\/(?!\/)|#)/i.test(u.trim()) && !/[\x00-\x1f\x7f]/.test(u), {
    message: "URL must start with https://, http://, mailto:, / or #",
  });

const link = z.object({
  label: z.string(),
  href: safeUrl,
});

const notes = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/notes" }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    date: z.coerce.date(),
    updated: z.coerce.date().optional(),
    tags: z.array(z.string()).default([]),
    /** Optional override; otherwise estimated from word count. */
    readingTime: z.string().optional(),
    draft: z.boolean().default(false),
  }),
});

const projects = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/projects" }),
  schema: z.object({
    title: z.string(),
    /** One line, shown on cards and as the page deck. */
    description: z.string(),
    /** Longer framing sentence for the project page. */
    summary: z.string().optional(),
    category: z.string(),
    status: z.enum(["active", "paused", "complete", "archived"]),
    featured: z.boolean().default(false),
    published: z.boolean().default(true),
    /** Lower numbers come first in lists. */
    order: z.number().default(100),
    /** Colour field for the project's artwork and card. */
    theme: z.enum(["ink", "oxide", "fog"]).default("ink"),
    /** Which composition from the shared artwork system (src/components/artwork). */
    artwork: z.enum(["rings", "bench", "map", "grid"]).default("grid"),
    /** True while the write-up is unwritten; the page then says so plainly. */
    needsContent: z.boolean().default(false),
    links: z.array(link).default([]),
  }),
});

const workbench = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/workbench" }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    date: z.coerce.date(),
    status: z.enum(["idea", "in progress", "paused", "abandoned", "done"]),
    tags: z.array(z.string()).default([]),
    links: z.array(link).default([]),
    draft: z.boolean().default(false),
  }),
});

const currentlyItem = z.object({
  label: z.string(),
  text: z.string(),
  href: safeUrl.optional(),
  /** Placeholder item: visible in dev, hidden in production. */
  draft: z.boolean().default(false),
});

const photo = z.object({
  /** Path under /public, e.g. /photos/harbour.jpg. Omit for a placeholder frame. */
  src: safeUrl.optional(),
  alt: z.string(),
  caption: z.string().optional(),
});

const pages = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/pages" }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    updated: z.coerce.date().optional(),
    draft: z.boolean().default(false),

    // ── home.md only ────────────────────────────────────────────────
    hero: z
      .object({
        annotation: z.string(),
        /** Three lines; the last is set in italic. */
        headline: z.tuple([z.string(), z.string(), z.string()]),
        intro: z.string(),
        link: link,
      })
      .optional(),
    selectedWork: z
      .object({
        /** Project ids (file names) to feature, in order. */
        projects: z.array(z.string()),
        workbench: z.object({ title: z.string(), description: z.string(), label: z.string() }),
      })
      .optional(),
    away: z
      .object({
        /**
         * "always": show on the live site.
         * "dev":    show only in dev / SHOW_DRAFTS builds (use until real photos exist).
         * "hidden": never show.
         */
        visibility: z.enum(["always", "dev", "hidden"]),
        headline: z.tuple([z.string(), z.string()]),
        text: z.string(),
        photos: z.array(photo).min(1).max(3),
      })
      .optional(),

    // ── now.md only (also feeds "Currently" on the homepage) ────────
    currently: z.array(currentlyItem).optional(),
  }),
});

export const collections = { notes, projects, workbench, pages };
