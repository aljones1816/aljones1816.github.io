/**
 * Seed library for the fake API: Alan's real content from fixtures/content/ (a snapshot from when
 * the content moved into the studio). Nothing here is invented writing.
 *
 * - Every repository file is a published document whose working copy equals the public copy,
 *   except where noted below.
 * - "Living Terrain" (workbench) carries unpublished changes so the "published, with changes"
 *   state, the figure and pull quote node views, the diff summary and revision history have
 *   something real to show. The added passages are sentences from the site's own colophon
 *   (fixtures/content/pages/colophon.md), and the figure is the Mount Desert Island plate with the
 *   caption and description from src/data/terrain/mount-desert-island-01.json.
 * - "Untitled draft" is a clearly generic placeholder used to show validation errors.
 */
import { parseFrontmatter, splitFrontmatter } from "@survey-studio/render";
import type { Collection, Revision, StudioDocument } from "./types.ts";
import { wordCount } from "../lib/text.ts";

const files = import.meta.glob("@site/fixtures/content/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const terrainFiles = import.meta.glob("@site/src/data/terrain/*-0[0-9].json", { import: "default", eager: true }) as Record<string, TerrainManifest>;

interface TerrainManifest {
  id: string;
  title: string;
  caption: string;
  description: string;
  regionName: string;
}

export const TERRAIN: TerrainManifest[] = Object.values(terrainFiles).map((t) => ({ id: t.id, title: t.title, caption: t.caption, description: t.description, regionName: t.regionName }));

export function repoFiles(): { collection: Collection; slug: string; source: string }[] {
  return Object.entries(files)
    .map(([path, source]) => {
      const m = /content\/([a-z]+)\/([^/]+)\.md$/.exec(path)!;
      return { collection: m[1] as Collection, slug: m[2], source };
    })
    .sort((a, b) => a.collection.localeCompare(b.collection) || a.slug.localeCompare(b.slug));
}

const colophon = () => repoFiles().find((f) => f.collection === "pages" && f.slug === "colophon")?.source ?? "";

/** A sentence-exact quotation from the colophon, or "" if the colophon text has changed. */
function fromColophon(startsWith: string, endsWith: string): string {
  const text = colophon();
  const i = text.indexOf(startsWith);
  if (i < 0) return "";
  const j = text.indexOf(endsWith, i);
  return j < 0 ? "" : text.slice(i, j + endsWith.length);
}

function livingTerrainSteps(published: string) {
  const mdi = TERRAIN.find((t) => t.id === "mount-desert-island-01");
  const p1 = fromColophon("The contour artwork on the homepage", "two for each place.");
  const p2 = fromColophon("All six come from the USGS", "NAVD88 datum.");
  const p3 = fromColophon("A reproducible pipeline", "no invented underwater terrain.");
  const quote = "Lakes, rivers and the sea are left as quiet, flat water: there is no invented underwater terrain.";
  const figure = mdi
    ? `:::figure\n![${mdi.description}](/terrain/${mdi.id}/static.svg)\n\n${mdi.caption}. Study 03, contours every 20 m.\n:::`
    : "";
  const base = published.replace(/\n+$/, "\n");
  const join = (...blocks: string[]) => base + "\n" + blocks.filter(Boolean).join("\n\n") + "\n";
  return [
    { minutesAgo: 180, reason: "autosave" as const, source: join(p1) },
    { minutesAgo: 150, reason: "autosave" as const, source: join(p1, figure) },
    { minutesAgo: 95, reason: "mode-switch" as const, source: join(p1, figure, p2) },
    { minutesAgo: 41, reason: "autosave" as const, source: join(p1, figure, p2, "## Data", p3) },
    { minutesAgo: 12, reason: "autosave" as const, source: join(p1, figure, `:::pullquote{excerpt}\n${quote}\n:::`, p2, "## Data", p3) },
  ];
}

const UNTITLED = `---
title: "Untitled draft"
description: ""
date: 2026-12-14
tags: []
---

Placeholder text for a draft that is not ready. The block below has no alt text, and the one after it is a directive the studio does not know, so publishing is blocked until both are dealt with.

:::figure
![](/media/placeholder.jpg)

A caption.
:::

::mystery-embed{x=1}
`;

export interface Seed {
  docs: StudioDocument[];
  revisions: Revision[];
}

let n = 0;
const rid = () => `rev_${(++n).toString(36).padStart(4, "0")}`;

export function buildSeed(now = Date.now()): Seed {
  n = 0;
  const docs: StudioDocument[] = [];
  const revisions: Revision[] = [];
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();

  for (const f of repoFiles()) {
    const data = parseFrontmatter(splitFrontmatter(f.source).raw ?? "").data;
    const dated = (typeof data.updated === "string" && data.updated) || (typeof data.date === "string" && data.date) || "2026-12-14";
    const at = new Date(dated + "T09:00:00Z").toISOString();
    const isDraftOnly = data.draft === true; // e.g. the typography specimen: never meant for publication
    const doc: StudioDocument = {
      id: `${f.collection}-${f.slug}`,
      collection: f.collection,
      slug: f.slug,
      title: String(data.title ?? f.slug),
      description: String(data.description ?? ""),
      status: isDraftOnly ? "draft" : "published",
      tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
      words: wordCount(f.source),
      createdAt: at,
      updatedAt: at,
      publishedAt: isDraftOnly ? null : at,
      source: f.source,
      version: 1,
      publishedSource: isDraftOnly ? null : f.source,
    };
    revisions.push({ id: rid(), docId: doc.id, version: 1, createdAt: at, reason: isDraftOnly ? "imported" : "published", note: isDraftOnly ? "Imported from the repository" : "Imported from the repository (public copy)", words: doc.words, source: f.source });

    if (f.collection === "workbench" && f.slug === "living-terrain") {
      const steps = livingTerrainSteps(f.source);
      let v = 1;
      for (const s of steps) {
        v++;
        revisions.push({ id: rid(), docId: doc.id, version: v, createdAt: ago(s.minutesAgo), reason: s.reason, words: wordCount(s.source), source: s.source });
      }
      const last = steps[steps.length - 1];
      Object.assign(doc, { source: last.source, version: v, updatedAt: ago(last.minutesAgo), status: "changed", words: wordCount(last.source) });
    }
    docs.push(doc);
  }

  const untitled: StudioDocument = {
    id: "notes-untitled-draft",
    collection: "notes",
    slug: "untitled-draft",
    title: "Untitled draft",
    description: "",
    status: "draft",
    tags: [],
    words: wordCount(UNTITLED),
    createdAt: ago(64),
    updatedAt: ago(58),
    publishedAt: null,
    source: UNTITLED,
    version: 2,
    publishedSource: null,
  };
  revisions.push({ id: rid(), docId: untitled.id, version: 1, createdAt: ago(64), reason: "created", words: 0, source: UNTITLED.slice(0, UNTITLED.indexOf("\n---\n") + 5) });
  revisions.push({ id: rid(), docId: untitled.id, version: 2, createdAt: ago(58), reason: "autosave", words: untitled.words, source: UNTITLED });
  docs.push(untitled);
  return { docs, revisions };
}
