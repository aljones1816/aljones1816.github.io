// Draft visibility, shared by the Astro config (Markdown renderer) and page code.
//
// Drafts are shown during `astro dev`, or in any build where SHOW_DRAFTS=true is set
// (useful for a private review build). They are never shown in a normal production build,
// so they never reach the deployed site, RSS or the sitemap.
//
// In any Markdown body, a paragraph, h2–h4 or list item whose text starts with "[Draft" is a
// placeholder, e.g. `[Draft: what I'm reading]`. With drafts visible it gets the class `draft`
// (styled loudly in global.css); otherwise it is removed, so it is not in the built HTML at all.
// The shared renderer implements this (`drafts` option of studio/packages/render, FORMAT.md §3);
// `show` is passed explicitly from astro.config.mjs so the Markdown configuration (and therefore
// the content-layer cache) differs between dev and production builds.

export const SHOW_DRAFTS =
  process.env.SHOW_DRAFTS === "true" || process.argv.slice(2).includes("dev");
