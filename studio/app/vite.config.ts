import { defineConfig, type Plugin, type ProxyOptions } from "vite";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { appHeadersFile } from "../worker/src/headers.ts";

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

/**
 * Emit `_headers` into the build: Cloudflare's static-asset layer applies it to index.html, the SPA
 * fallback and every bundle. Generated from studio/worker/src/headers.ts, the same source the Worker
 * uses for API responses, so the CSP has one definition.
 */
function securityHeaders(): Plugin {
  return {
    name: "survey-studio:security-headers",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "_headers", source: appHeadersFile() });
    },
  };
}

// ---------------------------------------------------------------- /api proxy (local dev only)
//
// The Worker's local dev auth bypass needs a secret token (studio/worker/src/auth.ts) because
// `wrangler dev` cannot tell it the real socket peer. This proxy is the only thing that knows the
// token, and it adds it only for clients connected over loopback; LAN clients (`vite --host`, a
// phone on the same Wi-Fi) are refused before they reach the Worker. To use the studio from a
// phone, see studio/docs/PERSISTENCE.md, "Trying the studio on an iPhone or iPad".

const API_TARGET = `http://127.0.0.1:${process.env.STUDIO_API_PORT ?? 8787}`;
const TOKEN_HEADER = "x-studio-dev-token";

/** STUDIO_DEV_TOKEN from the environment (the dev launcher sets a per-run one), else studio/worker/.dev.vars. */
function devToken(): string | null {
  if (process.env.STUDIO_DEV_TOKEN) return process.env.STUDIO_DEV_TOKEN;
  try {
    const vars = fs.readFileSync(path.join(SITE, "studio/worker/.dev.vars"), "utf8");
    return /^\s*STUDIO_DEV_TOKEN\s*=\s*"?([^"\s]+)"?\s*$/m.exec(vars)?.[1] ?? null;
  } catch {
    return null;
  }
}

const isLoopback = (addr: string | undefined) => !!addr && /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(addr);

/** Refuse /api to anything but a loopback client, before Vite's own proxy runs. */
function loopbackOnlyApi(): Plugin {
  const guard = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, next: () => void) => {
    if (!(req.url ?? "").startsWith("/api") || isLoopback(req.socket.remoteAddress)) return next();
    res.statusCode = 403;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "lan_refused", message: "The local studio API only answers this computer. Use a tunnel with Cloudflare Access to try it on another device." }));
  };
  return {
    name: "survey-studio:loopback-only-api",
    configureServer: (server) => void server.middlewares.use(guard),
    configurePreviewServer: (server) => void server.middlewares.use(guard),
  };
}

function apiProxy(): ProxyOptions {
  const token = devToken();
  return {
    target: API_TARGET,
    changeOrigin: true,
    configure(proxy) {
      proxy.on("proxyReq", (proxyReq, req) => {
        proxyReq.removeHeader(TOKEN_HEADER); // never forward a client-supplied one
        if (token && isLoopback(req.socket.remoteAddress)) proxyReq.setHeader(TOKEN_HEADER, token);
      });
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
  plugins: [terrainPlates(), loopbackOnlyApi(), securityHeaders()],
  // /api goes to the Worker (`npm run dev -w @survey-studio/worker`, wrangler dev on 8787).
  server: { port: 4175, strictPort: true, fs: { allow: [SITE] }, proxy: { "/api": apiProxy() } },
  preview: { port: 4176, strictPort: true, proxy: { "/api": apiProxy() } },
  build: { target: "es2022", sourcemap: false, chunkSizeWarningLimit: 900 },
});
