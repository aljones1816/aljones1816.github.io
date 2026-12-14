import { defineConfig, type Plugin } from "vite";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

/** Repository root: the studio shares the public site's content, tokens, CSS and font install. */
const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Serve the site's static terrain plates (`/terrain/<id>/static.svg`) to the studio, and copy just
 * those files into the build. The rest of the site's /public is not exposed.
 */
function terrainPlates(): Plugin {
  const dir = path.join(SITE, "public/terrain");
  const re = /^\/terrain\/([a-z0-9-]+)\/static\.svg$/;
  return {
    name: "survey-studio:terrain-plates",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const m = re.exec((req.url ?? "").split("?")[0]);
        const file = m && path.join(dir, m[1], "static.svg");
        if (!file || !fs.existsSync(file)) return next();
        res.setHeader("Content-Type", "image/svg+xml");
        fs.createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      if (!fs.existsSync(dir)) return;
      for (const id of fs.readdirSync(dir)) {
        const file = path.join(dir, id, "static.svg");
        if (fs.existsSync(file)) this.emitFile({ type: "asset", fileName: `terrain/${id}/static.svg`, source: fs.readFileSync(file) });
      }
    },
  };
}

export default defineConfig({
  resolve: {
    alias: {
      "@site": SITE,
      // Fonts come from the public site's own @fontsource install (no second copy).
      "@site-modules": path.join(SITE, "node_modules"),
    },
  },
  plugins: [terrainPlates()],
  // /api goes to the Worker (`npm run dev -w @survey-studio/worker`, wrangler dev on 8787).
  server: { port: 4175, strictPort: true, fs: { allow: [SITE] }, proxy: { "/api": { target: `http://127.0.0.1:${process.env.STUDIO_API_PORT ?? 8787}`, changeOrigin: true } } },
  preview: { port: 4176, strictPort: true, proxy: { "/api": { target: `http://127.0.0.1:${process.env.STUDIO_API_PORT ?? 8787}`, changeOrigin: true } } },
  build: { target: "es2022", sourcemap: false, chunkSizeWarningLimit: 900 },
});
