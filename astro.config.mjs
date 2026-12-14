// @ts-check
import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { studioMarkdown } from "./studio/packages/render/src/astro.ts";
import { SHOW_DRAFTS } from "./src/lib/drafts.mjs";
import { buildResolvers } from "./src/lib/render-resolvers.mjs";

// Project and article cards, terrain plates and responsive studio images resolve against the
// repository's own content. The digest is part of the processor options, so a change to what the
// lookups return also changes the Markdown configuration (and with it Astro's content cache).
const ROOT = fileURLToPath(new URL(".", import.meta.url));
const { resolvers, data: resolverData } = buildResolvers(ROOT, SHOW_DRAFTS);
const resolverDigest = createHash("sha256").update(JSON.stringify(resolverData)).digest("hex").slice(0, 16);

export default defineConfig({
  site: "https://alanjones.dev",
  output: "static",
  trailingSlash: "ignore",
  build: { format: "directory" },
  // Review builds with SHOW_DRAFTS=true keep a separate content cache, so rendered draft
  // placeholders can never leak into a normal production build (and vice versa).
  cacheDir: SHOW_DRAFTS ? "./node_modules/.astro-drafts" : "./node_modules/.astro",
  integrations: [
    sitemap({
      // Draft entries are never built in production, so they never appear here.
      filter: (page) => !page.endsWith("/404/") && !page.endsWith("/404"),
    }),
  ],
  markdown: {
    // The Survey Studio renderer (studio/packages/render), the same one the studio preview runs,
    // so published components render here exactly as previewed. Format: studio/docs/FORMAT.md.
    // `[Draft…]` placeholders behave as src/lib/drafts.mjs describes. Raw HTML in hand-written
    // `pages` is trusted; everything else is sanitized.
    processor: studioMarkdown({ drafts: { show: SHOW_DRAFTS }, trustedCollections: ["pages"], resolvers, resolverDigest }),
    shikiConfig: {
      // Colours come from CSS custom properties in global.css, so code matches the palette.
      theme: "css-variables",
      wrap: false,
    },
  },
  vite: {
    define: {
      __SHOW_DRAFTS__: JSON.stringify(SHOW_DRAFTS),
    },
  },
});
