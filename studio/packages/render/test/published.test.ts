/**
 * The published-blocks fixture (test/fixtures/published-blocks.md, not site content): studio media
 * in a figure, a pull quote and a gallery, rendered with the shared site resolvers the public build
 * uses (src/lib/render-resolvers.mjs → siteResolvers). Pins the responsive image HTML.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mediaRefs, parseMediaUrl, renderMarkdown, siteResolvers, splitFrontmatter, validate, type MediaManifest } from "../src/index.ts";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const source = fs.readFileSync(path.join(dir, "published-blocks.md"), "utf8");
const media = JSON.parse(fs.readFileSync(path.join(dir, "media.json"), "utf8")) as MediaManifest[];
const body = splitFrontmatter(source).body;

const site = siteResolvers({ entries: [], terrain: [], media });
const studio = siteResolvers({ entries: [], terrain: [], media, mediaUrl: (id, name) => `/api/media/${id}/files/${name}` });

describe("published blocks fixture", () => {
  it("renders the figure with width, height, srcset and sizes from the manifest", async () => {
    const { html, diagnostics } = await renderMarkdown(body, { resolvers: site });
    expect(diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(html).toContain(
      '<img src="/media/0123456789abcdef/1600.webp" alt="A test card: blue field, red band, green corner" width="1600" height="800" srcset="/media/0123456789abcdef/640.webp 640w, /media/0123456789abcdef/1024.webp 1024w, /media/0123456789abcdef/1600.webp 1600w, /media/0123456789abcdef/2400.webp 2400w" sizes="(min-width: 46rem) 42rem, 100vw" decoding="async">',
    );
    expect(html).toMatch(/<figure class="figure">[\s\S]*<figcaption>Caption for the figure\.<\/figcaption>\n<\/figure>/);
  });

  it("renders the pull quote and gallery, each gallery image with its own srcset", async () => {
    const { html } = await renderMarkdown(body, { resolvers: site });
    expect(html).toContain('<figure class="pullquote">\n<blockquote>\n<p>A pulled line from the fixture.</p>\n</blockquote>\n</figure>');
    expect(html).toContain('<figure class="gallery gallery--cols-');
    expect(html).toContain('src="/media/0123456789abcdef/1024.webp" alt="First test card" width="1024" height="512" srcset="/media/0123456789abcdef/640.webp 640w');
    expect(html).toContain('src="/media/fedcba9876543210/640.webp" alt="Second test card" width="640" height="457" srcset="/media/fedcba9876543210/640.webp 640w, /media/fedcba9876543210/700.webp 700w"');
  });

  it("leaves an image the library does not know as a plain img (no invented dimensions)", async () => {
    const { html } = await renderMarkdown(body, { resolvers: site });
    expect(html).toContain('<img src="/media/aaaaaaaaaaaaaaaa/640.webp" alt="Not in the library"');
    expect(html).not.toMatch(/aaaaaaaaaaaaaaaa\/640\.webp" alt="Not in the library" width/);
  });

  it("renders the same HTML in the studio, with only the media URL prefix changed", async () => {
    const a = (await renderMarkdown(body, { resolvers: site })).html;
    const b = (await renderMarkdown(body, { resolvers: studio })).html;
    expect(b).toContain("/api/media/0123456789abcdef/files/1600.webp");
    expect(b.replaceAll(/\/api\/media\/([a-f0-9]{16})\/files\//g, "/media/$1/")).toBe(a);
  });

  it("finds every studio media id the document refers to", () => {
    expect(mediaRefs(source)).toEqual(["0123456789abcdef", "fedcba9876543210", "aaaaaaaaaaaaaaaa"]);
    expect(parseMediaUrl("/media/0123456789abcdef/1600.webp")).toEqual({ id: "0123456789abcdef", name: "1600.webp" });
    expect(parseMediaUrl("/media/0123456789abcdef/../x")).toBeNull();
    expect(parseMediaUrl("/media/0123456789ABCDEF/1600.webp")).toBeNull();
  });

  it("validates cleanly with the resolvers", () => {
    expect(validate(source, site).filter((d) => d.level === "error")).toEqual([]);
  });
});

describe("siteResolvers references", () => {
  const entries = [
    { collection: "notes" as const, slug: "public-note", title: "Public", description: "d", date: "2026-01-02", hidden: false },
    { collection: "notes" as const, slug: "hidden-note", title: "Hidden", hidden: true },
    { collection: "projects" as const, slug: "proj", title: "Project", description: "p", hidden: false },
  ];
  it("links with the site's trailing-slash URLs and hides drafts unless asked", () => {
    const r = siteResolvers({ entries, terrain: [] });
    expect(r.article!("public-note")).toEqual({ title: "Public", description: "d", href: "/notes/public-note/", date: "2026-01-02" });
    expect(r.article!("hidden-note")).toBeUndefined();
    expect(r.project!("proj")).toMatchObject({ href: "/projects/proj/" });
    expect(siteResolvers({ entries, terrain: [], showHidden: true }).article!("hidden-note")).toMatchObject({ href: "/notes/hidden-note/" });
  });
});
