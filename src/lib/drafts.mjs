// Draft visibility, shared by the Astro config (Markdown plugin) and page code.
//
// Drafts are shown during `astro dev`, or in any build where SHOW_DRAFTS=true is set
// (useful for a private review build). They are never shown in a normal production build,
// so they never reach the deployed site, RSS or the sitemap.

export const SHOW_DRAFTS =
  process.env.SHOW_DRAFTS === "true" || process.argv.slice(2).includes("dev");

const DRAFT_PATTERN = /^\s*\[Draft\b/i;

function textOf(node) {
  if (!node) return "";
  if (typeof node.value === "string") return node.value;
  if (Array.isArray(node.children)) return node.children.map(textOf).join("");
  return "";
}

/**
 * Sätteri hast plugin (Astro 7's Markdown processor). Any paragraph, heading or list item
 * whose text starts with "[Draft" is a draft placeholder, e.g.
 *
 *     [Draft: what I'm reading]
 *
 * With drafts visible it gets the class `draft` (styled loudly in global.css).
 * Otherwise it is removed, so it is not in the built HTML at all.
 *
 * `show` is passed explicitly from astro.config.mjs so the Markdown configuration
 * (and therefore the content-layer cache) differs between dev and production builds.
 */
export function draftsPlugin({ show }) {
  return {
    name: "alanjones-drafts",
    element: {
      filter: ["p", "li", "h2", "h3", "h4"],
      visit(node, ctx) {
        if (!DRAFT_PATTERN.test(textOf(node))) return;
        if (!show) {
          ctx.removeNode(node);
          return;
        }
        const existing = node.properties?.className ?? [];
        ctx.setField(node, "properties", {
          ...node.properties,
          className: [...(Array.isArray(existing) ? existing : [existing]), "draft"],
        });
      },
    },
  };
}
