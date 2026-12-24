// @ts-check
import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { studioMarkdown } from "./studio/packages/render/src/astro.ts";
import { SHOW_DRAFTS } from "./src/lib/drafts.mjs";
import { buildResolvers } from "./src/lib/render-resolvers.mjs";
import cspCheck from "./src/integrations/csp-check.mjs";
import terrainRender from "./src/integrations/terrain-render.mjs";

// Project and article cards, terrain plates and responsive studio images resolve against the
// content scripts/content.mjs wrote (from Survey Studio). The digest is part of the processor options, so a change to what the
// lookups return also changes the Markdown configuration (and with it Astro's content cache).
const ROOT = fileURLToPath(new URL(".", import.meta.url));
const { resolvers, data: resolverData } = buildResolvers(ROOT, SHOW_DRAFTS);
const resolverDigest = createHash("sha256").update(JSON.stringify(resolverData)).digest("hex").slice(0, 16);

// Old URLs of renamed notes and projects, recorded by Survey Studio when a renamed document is
// published and written here by scripts/content.mjs (studio/docs/PUBLISHING.md):
// { "/notes/old-slug": "/notes/new-slug/" }. Astro writes a small redirect page at each old address.
const redirectsFile = new URL("./src/data/redirects.json", import.meta.url);
/** @type {Record<string, string>} */
const redirects = fs.existsSync(redirectsFile) ? JSON.parse(fs.readFileSync(redirectsFile, "utf8")) : {};

export default defineConfig({
  site: "https://alanjones.dev",
  output: "static",
  trailingSlash: "ignore",
  // Scripts, styles and fonts. Its cache rule is in public/_headers; keep the two in step.
  build: { format: "directory", assets: "_assets" },
  redirects,
  // Review builds with SHOW_DRAFTS=true keep a separate content cache, so rendered draft
  // placeholders can never leak into a normal production build (and vice versa).
  cacheDir: SHOW_DRAFTS ? "./node_modules/.astro-drafts" : "./node_modules/.astro",
  integrations: [
    // Writes each terrain study's static.svg from the pipeline's data and its treatment.
    terrainRender(),
    // Fails the build if an inline script is not allowed by public/_headers' CSP (by hash).
    cspCheck(),
    sitemap({
      // Draft entries are never built in production, so they never appear here.
      // Redirect pages (old URLs of renamed notes) are not pages either.
      filter: (page) => !page.endsWith("/404/") && !page.endsWith("/404") && !Object.keys(redirects).some((from) => new URL(page).pathname.replace(/\/$/, "") === from),
    }),
  ],
  markdown: {
    // The Survey Studio renderer (studio/packages/render), the same one the studio preview runs,
    // so published components render here exactly as previewed. Format: studio/docs/FORMAT.md.
    // `[Draft…]` placeholders behave as src/lib/drafts.mjs describes. Raw HTML is sanitized in
    // every collection (pages allow only the colophon's colour swatches), and a renderer error
    // fails the build outside `astro dev`.
    processor: studioMarkdown({ drafts: { show: SHOW_DRAFTS }, resolvers, resolverDigest }),
    shikiConfig: {
      // Colours come from CSS custom properties in global.css, so code matches the palette.
      theme: "css-variables",
      wrap: false,
    },
  },
  vite: {
    define: {
      __SHOW_DRAFTS__: JSON.stringify(SHOW_DRAFTS),
      // The terrain's review-only query switches (?daylight=…): dev and SHOW_DRAFTS review
      // builds, or a build with TERRAIN_REVIEW=true (a mockup of the public site, no drafts).
      __TERRAIN_REVIEW__: JSON.stringify(SHOW_DRAFTS || process.env.TERRAIN_REVIEW === "true"),
    },
  },
});
