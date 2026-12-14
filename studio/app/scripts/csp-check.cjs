/**
 * The built studio under its real Content-Security-Policy, in a real browser.
 *
 *   npm run build (from studio/), then: node studio/app/scripts/csp-check.cjs [outDir]
 *
 * Runs `wrangler dev --local` with the production wrangler.jsonc: the Worker plus the app build as
 * static assets, with the `_headers` file the build emits (CSP and security headers from
 * studio/worker/src/headers.ts). Seeds a throwaway local D1 with the site's content plus a document
 * that uses math, code and a library image, then drives the preinstalled Playwright Chromium through
 * the overview, library, rich editor, source mode, preview (the srcdoc frame), media library with a
 * real upload, and settings. FAILS on any `securitypolicyviolation` event or console error.
 *
 * Positive controls prove the detector works: an inline script in the page and an external image in
 * the preview frame must both be reported as violations.
 *
 * The dev auth bypass is used (per-run token sent by the browser as `X-Studio-Dev-Token`), exactly
 * as in local development; nothing here talks to Cloudflare. Stops every process it starts.
 */
const { spawn, execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
let playwright;
try {
  playwright = require("playwright");
} catch {
  playwright = require("/opt/node-tools/node_modules/playwright");
}

const APP = path.resolve(__dirname, "..");
const STUDIO = path.resolve(APP, "..");
const WORKER = path.join(STUDIO, "worker");
const NM = path.join(STUDIO, "node_modules");
const OUT = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), "studio-csp-check"));
const PORT = 19000 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}`;
const TOKEN = crypto.randomBytes(24).toString("hex");
const TOKEN_HEADERS = { "X-Studio-Dev-Token": TOKEN };
const ENV = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!fs.existsSync(path.join(APP, "dist/_headers"))) {
  console.error("studio/app/dist/_headers is missing: run `npm run build` in studio/ first.");
  process.exit(2);
}
fs.mkdirSync(OUT, { recursive: true });
const state = fs.mkdtempSync(path.join(os.tmpdir(), "studio-csp-d1-"));

/** A small RGB PNG (a gradient), so the upload pipeline has real pixels to resize. */
function png(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = (x * 255) / w;
      raw[o + 1] = (y * 255) / h;
      raw[o + 2] = 120;
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

let worker;
async function startWorker() {
  worker = spawn(process.execPath, [path.join(NM, "wrangler/bin/wrangler.js"), "dev", "--local", "--ip", "127.0.0.1", "--port", String(PORT), "--persist-to", state, "--var", "STUDIO_DEV_AUTH_BYPASS:1", "--var", `STUDIO_DEV_TOKEN:${TOKEN}`, "--show-interactive-dev-session=false"], { cwd: WORKER, env: ENV, stdio: ["ignore", "pipe", "pipe"], detached: true });
  worker.log = "";
  worker.stdout.on("data", (d) => (worker.log += d));
  worker.stderr.on("data", (d) => (worker.log += d));
  for (let i = 0; i < 240; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`, { headers: TOKEN_HEADERS })).ok) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`wrangler dev did not start:\n${worker.log}`);
}
async function stopWorker() {
  if (!worker || worker.exitCode !== null) return;
  const done = new Promise((r) => worker.once("exit", r));
  try {
    process.kill(-worker.pid, "SIGTERM");
  } catch {}
  await Promise.race([done, sleep(3000)]);
  try {
    process.kill(-worker.pid, "SIGKILL");
  } catch {}
}
async function api(method, p, body) {
  const origin = method === "GET" ? {} : { Origin: BASE };
  const r = await fetch(BASE + p, { method, headers: { ...TOKEN_HEADERS, ...origin, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${await r.text()}`);
  return r.json();
}

/**
 * Reports violations from every frame it runs in to the test (an exposed binding, so nothing is lost
 * when the page navigates); in a frame without the binding (srcdoc) it reports through the top frame.
 */
const RECORDER = `
  (() => {
    const report = (v) => { try { (window.__reportCsp ?? window.top.__reportCsp)(v); } catch {} };
    document.addEventListener("securitypolicyviolation", (e) => {
      report({ frame: location.href.slice(0, 60), directive: e.violatedDirective, blocked: e.blockedURI, source: e.sourceFile, line: e.lineNumber, sample: e.sample });
    }, true);
  })();
`;

const MATH_DOC = `---
title: CSP check
description: Math, code and a library image under the production policy.
date: 2026-12-14
tags: [test]
---

Inline math $e^{i\\pi} + 1 = 0$ and a display block:

$$
\\int_0^1 x^2\\,dx = \\frac{1}{3}
$$

\`\`\`ts title="hello.ts"
export const hello = (name: string) => \`Hello, \${name}\`;
\`\`\`

| a | b |
|---|---|
| 1 | 2 |

> A quote with a [link](/notes/).
`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
}

(async () => {
  let browser;
  try {
    execFileSync(process.execPath, [path.join(WORKER, "scripts/seed.ts"), "--persist", state], { cwd: WORKER, env: ENV, stdio: "pipe" });
    await startWorker();

    // Headers on the app shell, the SPA fallback and a bundle.
    const index = fs.readFileSync(path.join(APP, "dist/index.html"), "utf8");
    const bundle = /src="(\/assets\/[^"]+\.js)"/.exec(index)[1];
    for (const p of ["/", "/doc/anything/source", bundle]) {
      const r = await fetch(BASE + p);
      const csp = r.headers.get("content-security-policy") ?? "";
      check(`headers on ${p}`, r.status === 200 && csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'") && r.headers.get("x-frame-options") === "DENY" && r.headers.get("x-content-type-options") === "nosniff" && !!r.headers.get("strict-transport-security"), `status ${r.status}; csp ${csp.slice(0, 60)}…`);
    }
    const hf = await fetch(BASE + "/_headers");
    check("the _headers file itself is not served", !(await hf.text()).includes("Content-Security-Policy"));

    // A document with math, code and a table; an image is added after the upload below.
    const docs = await api("GET", "/api/documents");
    const seeded = docs.find((d) => d.collection === "notes") ?? docs[0];
    await api("POST", "/api/documents", { id: "csp_math_doc", collection: "notes", slug: "csp-check", source: MATH_DOC });

    browser = await playwright.chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: TOKEN_HEADERS });
    const allViolations = [];
    await ctx.exposeBinding("__reportCsp", (_src, v) => void allViolations.push(v));
    await ctx.addInitScript(RECORDER);
    const page = await ctx.newPage();
    const consoleErrors = [];
    page.on("console", (m) => {
      if (m.type() === "error" || /Content Security Policy|Refused to/i.test(m.text())) consoleErrors.push(m.text().slice(0, 300));
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e.message).slice(0, 300)}`));
    const violations = async () => (await page.waitForTimeout(200), allViolations.slice());
    const settle = async () => {
      await page.waitForLoadState("networkidle").catch(() => undefined);
      await page.waitForTimeout(600);
    };
    const visit = async (name, url, selector) => {
      await page.goto(BASE + url);
      if (selector) await page.waitForSelector(selector, { timeout: 20000 });
      await settle();
      await page.screenshot({ path: path.join(OUT, `${name}.png`) });
    };

    await visit("overview", "/", "#app *");
    await visit("library", "/writing", "#app *");
    await visit("rich-math", "/doc/csp_math_doc", ".ed .pm");
    await visit("source-math", "/doc/csp_math_doc/source", ".src-editor");
    await visit("preview-math", "/doc/csp_math_doc/preview", "iframe.pv__frame");
    const frame = page.frames().find((f) => f.url() === "about:srcdoc");
    const katexInFrame = frame ? await frame.$$eval(".katex", (els) => els.length).catch(() => 0) : 0;
    const fontsInFrame = frame ? await frame.evaluate(async () => (await document.fonts.ready, [...document.fonts].filter((f) => f.status === "loaded").length)).catch(() => 0) : 0;
    check("preview frame renders KaTeX and loads fonts under the CSP", katexInFrame > 0 && fontsInFrame > 0, `katex nodes ${katexInFrame}, loaded faces ${fontsInFrame}`);
    if (seeded) await visit("preview-seeded", `/doc/${seeded.id}/preview`, "iframe.pv__frame");

    // Media library: a real upload (blob: preview, canvas resize, PUTs to the API).
    await visit("media", "/media", "#app *");
    const file = path.join(state, "csp-upload.png");
    fs.writeFileSync(file, png(1200, 800));
    await page.setInputFiles('input[type="file"]', file);
    await page.waitForSelector("dialog.mup", { timeout: 10000 });
    await page.fill("#mup-alt", "A gradient used by the CSP check.");
    await page.waitForSelector("dialog.mup .btn--primary:not([disabled])", { timeout: 60000 });
    await page.click("dialog.mup .btn--primary");
    await page.waitForSelector(".mlib__card img", { timeout: 20000 });
    await settle();
    await page.screenshot({ path: path.join(OUT, "media-uploaded.png") });
    const media = await api("GET", "/api/media");
    check("upload completed through the app", media.length === 1 && media[0].status === "ready", `media: ${media.length}, status ${media[0]?.status}`);

    // The image in a document: editor and preview load it from /api/media.
    if (media[0]?.markdownUrl) {
      const d = await api("GET", "/api/documents/csp_math_doc");
      await api("PUT", "/api/documents/csp_math_doc/draft", { source: `${d.source}\n![A gradient](${media[0].markdownUrl})\n`, baseVersion: d.version });
      await visit("rich-image", "/doc/csp_math_doc", ".ed .pm");
      await page.waitForFunction(() => [...document.querySelectorAll(".ed img")].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 }).then(
        () => check("library image loads in the editor", true),
        () => check("library image loads in the editor", false),
      );
      await visit("preview-image", "/doc/csp_math_doc/preview", "iframe.pv__frame");
      const f2 = page.frames().find((f) => f.url() === "about:srcdoc");
      const imgOk = f2 ? await f2.waitForFunction(() => [...document.images].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 }).then(() => true, () => false) : false;
      check("library image loads in the preview frame", imgOk);
    }
    await visit("settings", "/settings", "#app *");

    const seen = await violations();
    check("no CSP violations across the app", seen.length === 0, seen.length ? JSON.stringify(seen.slice(0, 5)) : "");
    check("no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 5).join("\n      "));

    // Positive controls: the detector catches violations in the page and in the preview frame.
    await page.evaluate(() => {
      const s = document.createElement("script");
      s.textContent = "window.__inlineRan = true";
      document.body.append(s);
    });
    await page.waitForTimeout(300);
    const ran = await page.evaluate(() => window.__inlineRan === true);
    await visit("control-preview", "/doc/csp_math_doc/preview", "iframe.pv__frame");
    const f3 = page.frames().find((f) => f.url() === "about:srcdoc");
    await f3?.evaluate(() => {
      const i = document.createElement("img");
      i.src = "https://example.com/beacon.png";
      document.body.append(i);
    });
    await page.waitForTimeout(800);
    const after = await violations();
    const consoleCsp = consoleErrors.filter((m) => /Content Security Policy|Refused to/i.test(m));
    check("control: an injected inline script is blocked and reported", !ran && (after.some((v) => /script-src/.test(v.directive)) || consoleCsp.some((m) => /script/i.test(m))), JSON.stringify(after.slice(0, 2)));
    check("control: an external image in the preview frame is blocked and reported", after.some((v) => /img-src/.test(v.directive)) || consoleCsp.some((m) => /example\.com/.test(m)), consoleCsp.slice(-1).join(""));
  } catch (e) {
    check("run", false, String(e && e.stack ? e.stack : e));
  } finally {
    await browser?.close().catch(() => undefined);
    await stopWorker();
    fs.rmSync(state, { recursive: true, force: true });
    const failed = results.filter((r) => !r.ok);
    fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
    console.log(`\n${results.length - failed.length}/${results.length} passed. Screenshots in ${OUT}`);
    process.exit(failed.length ? 1 : 0);
  }
})();
