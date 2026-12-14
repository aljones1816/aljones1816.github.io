/**
 * Reference lookups shared by the public build (astro.config.mjs → src/lib/render-resolvers.mjs)
 * and the studio preview (app/src/api/*). Both build their `Resolvers` here, from the same kind of
 * data, so a reference card, a terrain plate or a responsive image renders to the same HTML in the
 * preview and on the site. Only the media URL prefix differs: the studio serves draft media through
 * the authenticated API, the site from `/media/` in the repository.
 */
import type { MediaInfo, Resolvers } from "./components.ts";

export interface SiteEntry {
  collection: "notes" | "projects" | "workbench" | "pages";
  slug: string;
  title: string;
  description?: string;
  /** ISO date (notes). */
  date?: string;
  /** Hidden in production: `draft: true`, or `published: false` for projects. */
  hidden: boolean;
}

export interface TerrainEntry {
  id: string;
  caption: string;
  description: string;
}

/**
 * `public/media/<id>/media.json`: the public derivatives of one image, written by the publish
 * commit. Nothing private: no original, no camera data, no alt text (that lives in the Markdown).
 */
export interface MediaManifest {
  v: 1;
  id: string;
  width: number;
  height: number;
  /** The variants, smallest first. All one format. */
  files: { name: string; width: number; height: number; type: string; bytes: number }[];
}

export interface SiteResolverInput {
  entries: SiteEntry[];
  terrain: TerrainEntry[];
  media?: MediaManifest[];
  /** Resolve hidden (draft) entries too: dev and SHOW_DRAFTS builds. */
  showHidden?: boolean;
  /** URL of one media file. Default: the public path `/media/<id>/<name>`. */
  mediaUrl?: (id: string, name: string) => string;
}

/** Studio media URL as written in Markdown: `/media/<16 hex id>/<file name>`. */
export const MEDIA_URL_RE = /^\/media\/([a-f0-9]{16})\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

export function parseMediaUrl(url: string): { id: string; name: string } | null {
  const m = MEDIA_URL_RE.exec(url);
  return m ? { id: m[1], name: m[2] } : null;
}

/** Every studio media id a Markdown source refers to (any `/media/<id>/` URL), in order. */
export function mediaRefs(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/\/media\/([a-f0-9]{16})\//g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

const URL_PREFIX = { notes: "/notes/", projects: "/projects/", workbench: "/workbench/#", pages: "/" } as const;

export function siteResolvers(input: SiteResolverInput): Resolvers {
  const visible = (e: SiteEntry) => input.showHidden || !e.hidden;
  const find = (collection: SiteEntry["collection"], slug: string) => input.entries.find((e) => e.collection === collection && e.slug === slug && visible(e));
  const media = new Map((input.media ?? []).map((m) => [m.id, m]));
  const mediaUrl = input.mediaUrl ?? ((id: string, name: string) => `/media/${id}/${name}`);
  return {
    terrain: (study) => {
      const t = input.terrain.find((x) => x.id === study);
      return t && { title: t.caption, alt: t.description, src: `/terrain/${t.id}/static.svg` };
    },
    project: (id) => {
      const e = find("projects", id);
      return e && { title: e.title, description: e.description, href: `${URL_PREFIX.projects}${e.slug}/` };
    },
    article: (slug) => {
      const e = find("notes", slug);
      return e && { title: e.title, description: e.description, href: `${URL_PREFIX.notes}${e.slug}/`, date: e.date };
    },
    media: (src): MediaInfo | undefined => {
      const ref = parseMediaUrl(src);
      const m = ref && media.get(ref.id);
      if (!ref || !m) return undefined;
      const file = m.files.find((f) => f.name === ref.name);
      if (!file) return undefined;
      const same = m.files.filter((f) => f.type === file.type).sort((a, b) => a.width - b.width);
      return {
        src: mediaUrl(m.id, file.name),
        width: file.width,
        height: file.height,
        srcset: same.length > 1 ? same.map((f) => `${mediaUrl(m.id, f.name)} ${f.width}w`).join(", ") : undefined,
      };
    },
  };
}
