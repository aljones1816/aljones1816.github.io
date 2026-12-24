// @ts-check
/**
 * Renders each Living Terrain study's static.svg from the pipeline's data and the study's
 * treatment (src/components/terrain/render/) when dev or build starts. The pipeline owns the
 * data; this keeps the committed first-paint artwork in step with the art direction.
 *
 * The render code is TypeScript loaded by Node itself (type stripping), not through Astro's
 * config module runner, which must stay free for the Markdown renderer.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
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
      // Cloudflare's static assets compress text types only, so the .bin files (octet-stream)
      // would travel uncompressed. Write a gzip copy beside each one in dist/ (never committed:
      // the pipeline's data stays as published); the page reads it through DecompressionStream
      // and falls back to the raw file (client/elevation.ts).
      "astro:build:done": async ({ dir, logger }) => {
        const root = path.join(fileURLToPath(dir), "terrain");
        if (!fs.existsSync(root)) return;
        let raw = 0;
        let gz = 0;
        for (const id of fs.readdirSync(root)) {
          for (const name of ["elevation.bin", "layers.bin"]) {
            const f = path.join(root, id, name);
            if (!fs.existsSync(f)) continue;
            const buf = fs.readFileSync(f);
            const out = zlib.gzipSync(buf, { level: 9 });
            fs.writeFileSync(f + ".gz", out);
            raw += buf.length;
            gz += out.length;
          }
        }
        if (raw) logger.info(`terrain .bin.gz written: ${Math.round(raw / 1024)} KB → ${Math.round(gz / 1024)} KB`);
      },
    },
  };
}
