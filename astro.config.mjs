// @ts-check
import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";
import { satteri } from "@astrojs/markdown-satteri";
import { SHOW_DRAFTS, draftsPlugin } from "./src/lib/drafts.mjs";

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
    // Astro 7's default Markdown processor, extended with the draft-placeholder plugin.
    processor: satteri({ hastPlugins: [draftsPlugin({ show: SHOW_DRAFTS })] }),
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
