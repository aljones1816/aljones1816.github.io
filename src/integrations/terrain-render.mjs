// @ts-check
/**
 * Renders each Living Terrain study's static.svg from the pipeline's data and the study's
 * treatment (src/components/terrain/render/) when dev or build starts. The pipeline owns the
 * data; this keeps the committed first-paint artwork in step with the art direction.
 *
 * The render code is TypeScript loaded by Node itself (type stripping), not through Astro's
 * config module runner, which must stay free for the Markdown renderer.
 */
import { fileURLToPath } from "node:url";

/** @returns {import("astro").AstroIntegration} */
export default function terrainRender() {
  return {
    name: "terrain-render",
    hooks: {
      "astro:config:setup": async ({ config, logger }) => {
        const mod = new URL("../components/terrain/render/static.ts", import.meta.url).href;
        /** @type {{ renderStatics(root: string): Promise<{ id: string; bytes: number; changed: boolean }[]> }} */
        const { renderStatics } = await import(/* @vite-ignore */ mod);
        const out = await renderStatics(fileURLToPath(config.root));
        const changed = out.filter((o) => o.changed);
        logger.info(
          changed.length
            ? `re-rendered static.svg for ${changed.map((o) => `${o.id} (${Math.round(o.bytes / 1024)} KB)`).join(", ")}`
            : "static.svg up to date for every study",
        );
      },
    },
  };
}
