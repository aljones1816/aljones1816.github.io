// Reference lookups for the shared renderer (studio/packages/render) at build time: project and
// article cards, terrain plates and responsive studio images. The data comes from the repository
// itself (content frontmatter, terrain manifests, public/media/<id>/media.json), and the lookups
// are built by the same `siteResolvers` the studio preview uses, so both render the same HTML.
import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter, splitFrontmatter, siteResolvers } from "../../studio/packages/render/src/index.ts";

const COLLECTIONS = /** @type {const} */ (["notes", "projects", "workbench", "pages"]);

/** @param {string} root repository root */
export function loadSiteData(root) {
  /** @type {import("../../studio/packages/render/src/index.ts").SiteEntry[]} */
  const entries = [];
  for (const collection of COLLECTIONS) {
    const dir = path.join(root, "src/content", collection);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).sort()) {
      if (!file.endsWith(".md")) continue;
      const { raw } = splitFrontmatter(fs.readFileSync(path.join(dir, file), "utf8"));
      /** @type {Record<string, unknown>} */
      const data = raw === null ? {} : parseFrontmatter(raw).data;
      const str = (/** @type {unknown} */ v) => (typeof v === "string" ? v : undefined);
      entries.push({
        collection,
        slug: file.slice(0, -3),
        title: str(data.title) ?? "",
        description: str(data.description),
        date: str(data.date),
        hidden: collection === "projects" ? data.published === false : data.draft === true,
      });
    }
  }
  const tdir = path.join(root, "src/data/terrain");
  const terrain = fs.existsSync(tdir)
    ? fs
        .readdirSync(tdir)
        .filter((f) => f.endsWith(".json") && f !== "index.json")
        .sort()
        .map((f) => JSON.parse(fs.readFileSync(path.join(tdir, f), "utf8")))
        .map((t) => ({ id: String(t.id), caption: String(t.caption ?? ""), description: String(t.description ?? "") }))
    : [];
  const mdir = path.join(root, "public/media");
  const media = fs.existsSync(mdir)
    ? fs
        .readdirSync(mdir)
        .filter((id) => fs.existsSync(path.join(mdir, id, "media.json")))
        .sort()
        .map((id) => JSON.parse(fs.readFileSync(path.join(mdir, id, "media.json"), "utf8")))
    : [];
  return { entries, terrain, media };
}

/**
 * @param {string} root repository root
 * @param {boolean} showDrafts resolve draft entries too (dev and SHOW_DRAFTS builds)
 */
export function buildResolvers(root, showDrafts) {
  const data = loadSiteData(root);
  return { resolvers: siteResolvers({ ...data, showHidden: showDrafts }), data };
}
