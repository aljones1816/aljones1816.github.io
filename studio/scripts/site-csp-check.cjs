/**
 * The public site (alanjones.dev) under its real Content-Security-Policy, in a real browser.
 *
 *   npm run build (repository root), then:
 *   node studio/scripts/site-csp-check.cjs [--baseline <dist dir of a previous build>] [outDir]
 *
 * Serves the root `dist/` with `wrangler dev --local` and the root wrangler.jsonc, which is how
 * the `alanjones-site` Worker serves it (static assets with `public/_headers` applied, the
 * 404 page for unknown paths). It visits every built page, /rss.xml and an unknown path at 1440
 * and 390 px wide. On the homepage it also drives the terrain plate into Explore and then Relief
 * (WebGL, with Chromium's software GL). It FAILS on any `securitypolicyviolation` event, any
 * console error or page error, and any page without the CSP header.
 * A positive control proves the detector works: an inline script injected into a page must be
 * reported.
 *
 * With --baseline it also serves that directory on a second port, with no headers, and compares
 * full-page screenshots of every page at both widths pixel for pixel (SEC-03: sanitizing `pages`
 * must not change how they look). Motion is reduced and the terrain study is pinned so the pages
 * are deterministic.
 *
 * Local only: nothing here talks to Cloudflare. Stops every process it starts.
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
let playwright;
try {
  playwright = require("playwright");
} catch {
  playwright = require("/opt/node-tools/node_modules/playwright");
}

const STUDIO = path.resolve(__dirname, "..");
const ROOT = path.resolve(STUDIO, "..");
const WRANGLER = path.join(STUDIO, "node_modules/wrangler/bin/wrangler.js");
const args = process.argv.slice(2);
const bi = args.indexOf("--baseline");
const BASELINE = bi >= 0 ? path.resolve(args.splice(bi, 2)[1]) : null;
const OUT = path.resolve(args[0] ?? path.join(os.tmpdir(), "site-csp-check"));
const ENV = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WIDTHS = [1440, 390];

if (!fs.existsSync(path.join(ROOT, "dist/_headers"))) {
  console.error("dist/_headers is missing: run `npm run build` in the repository root first.");
  process.exit(2);
}
fs.mkdirSync(OUT, { recursive: true });

const servers = [];
async function serve(cwd, config, port) {
  const p = spawn(process.execPath, [WRANGLER, "dev", "--local", "--config", config, "--ip", "127.0.0.1", "--port", String(port), "--show-interactive-dev-session=false"], { cwd, env: ENV, stdio: ["ignore", "pipe", "pipe"], detached: true });
  p.log = "";
  p.stdout.on("data", (d) => (p.log += d));
  p.stderr.on("data", (d) => (p.log += d));
  servers.push(p);
  for (let i = 0; i < 240; i++) {
    try {
      if ((await fetch(`http://localhost:${port}/`)).ok) return `http://localhost:${port}`;
    } catch {}
    await sleep(250);
  }
  throw new Error(`wrangler dev did not start:\n${p.log}`);
}
async function stopAll() {
  for (const p of servers) {
    if (p.exitCode !== null) continue;
    const done = new Promise((r) => p.once("exit", r));
    try {
      process.kill(-p.pid, "SIGTERM");
    } catch {}
    await Promise.race([done, sleep(3000)]);
    try {
      process.kill(-p.pid, "SIGKILL");
    } catch {}
  }
}

/** Every page in dist/ as a URL path, plus the feed and an unknown path (the 404 page). */
function pages(dist) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === "index.html") out.push("/" + path.relative(dist, d).split(path.sep).join("/") + (d === dist ? "" : "/"));
    }
  };
  walk(dist);
  return [...out.map((p) => p.replace(/^\/\/$/, "/")).sort(), "/rss.xml", "/no-such-page/"];
}

const RECORDER = `
  document.addEventListener("securitypolicyviolation", (e) => {
    window.__reportCsp({ directive: e.effectiveDirective, blocked: e.blockedURI, sample: e.sample, url: location.pathname });
  }, true);
  try { sessionStorage.setItem("terrain-study", "casco-bay-01"); } catch {}
`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
}

async function context(browser, width, record) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", deviceScaleFactor: 1 });
  const violations = [];
  const errors = [];
  if (record) {
    await ctx.exposeBinding("__reportCsp", (_src, v) => void violations.push(v));
    await ctx.addInitScript(RECORDER);
  } else {
    await ctx.exposeBinding("__reportCsp", () => undefined);
    await ctx.addInitScript(RECORDER);
  }
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (m.type() === "error" || /Content Security Policy|Refused to/i.test(m.text())) errors.push(m.text().slice(0, 300));
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${String(e.message).slice(0, 300)}`));
  return { ctx, page, violations, errors };
}

async function settle(page) {
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.evaluate(() => document.fonts && document.fonts.ready);
  // The terrain plate attaches its live contour layer asynchronously and fades it in: wait for it,
  // so both builds are captured in the same state.
  if (await page.$("[data-terrain]")) {
    await page.waitForSelector(".terrain__live", { state: "attached", timeout: 8000 }).catch(() => undefined);
    await page.waitForTimeout(1500);
  }
  await page.waitForTimeout(400);
}

/** Pixel comparison of two PNG screenshots, done in the browser (no image library). */
async function samePixels(page, a, b) {
  return page.evaluate(
    async ([a64, b64]) => {
      const load = async (s) => createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob());
      const [ia, ib] = await Promise.all([load(a64), load(b64)]);
      if (ia.width !== ib.width || ia.height !== ib.height) return { same: false, why: `size ${ia.width}x${ia.height} vs ${ib.width}x${ib.height}` };
      const px = (img) => {
        const c = new OffscreenCanvas(img.width, img.height);
        const g = c.getContext("2d");
        g.drawImage(img, 0, 0);
        return g.getImageData(0, 0, img.width, img.height).data;
      };
      const da = px(ia);
      const db = px(ib);
      let diff = 0;
      for (let i = 0; i < da.length; i++) if (da[i] !== db[i]) diff++;
      return { same: diff === 0, why: `${diff} differing channel values` };
    },
    [a.toString("base64"), b.toString("base64")],
  );
}

(async () => {
  let browser;
  try {
    const base = await serve(ROOT, path.join(ROOT, "wrangler.jsonc"), 19500 + Math.floor(Math.random() * 200));
    let baseline = null;
    if (BASELINE) {
      const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "site-baseline-"));
      const cfg = path.join(cfgDir, "wrangler.jsonc");
      fs.writeFileSync(cfg, JSON.stringify({ name: "alanjones-site-baseline", compatibility_date: "2026-12-01", assets: { directory: BASELINE, not_found_handling: "404-page" } }));
      baseline = await serve(cfgDir, cfg, 19800 + Math.floor(Math.random() * 150));
    }

    // Headers: every page, the feed, the 404 page and an asset carry the policy; _headers is not served.
    const list = pages(path.join(ROOT, "dist"));
    const asset = /src="(\/_assets\/[^"]+\.js)"/.exec(fs.readFileSync(path.join(ROOT, "dist/index.html"), "utf8"))?.[1];
    for (const p of [...list, asset].filter(Boolean)) {
      const r = await fetch(base + p, { redirect: "manual" });
      const csp = r.headers.get("content-security-policy") ?? "";
      const want = p === "/no-such-page/" ? 404 : 200;
      check(`headers ${p}`, r.status === want && csp.includes("default-src 'none'") && csp.includes("script-src 'self' 'sha256-") && r.headers.get("x-content-type-options") === "nosniff" && r.headers.get("x-frame-options") === "DENY", `status ${r.status}; csp ${csp.slice(0, 50)}…`);
    }
    const hf = await fetch(base + "/_headers");
    check("the _headers file itself is not served", !(await hf.text()).includes("Content-Security-Policy"));

    browser = await playwright.chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
    let compared = 0;
    // Screenshots are compared on a blank page with no CSP (the site's policy forbids data: fetches).
    const cmpPage = await (await browser.newContext()).newPage();
    for (const width of WIDTHS) {
      const cur = await context(browser, width, true);
      const old = baseline ? await context(browser, width, false) : null;
      for (const p of list) {
        cur.violations.length = 0;
        cur.errors.length = 0;
        const resp = await cur.page.goto(base + p, { waitUntil: "load" });
        await settle(cur.page);
        const errs = cur.errors.filter((e) => !(p === "/no-such-page/" && /404/.test(e)));
        check(`${width}px ${p}: no CSP violations or errors`, cur.violations.length === 0 && errs.length === 0, JSON.stringify({ status: resp.status(), violations: cur.violations, errors: errs }).slice(0, 600));
        if (old && p !== "/rss.xml") {
          const a = await cur.page.screenshot({ fullPage: true, animations: "disabled" });
          await old.page.goto(baseline + p, { waitUntil: "load" });
          await settle(old.page);
          const b = await old.page.screenshot({ fullPage: true, animations: "disabled" });
          const name = `${width}${p.replace(/\//g, "_") || "_"}`;
          fs.writeFileSync(path.join(OUT, `${name}.new.png`), a);
          fs.writeFileSync(path.join(OUT, `${name}.old.png`), b);
          const r = await samePixels(cmpPage, a, b);
          compared++;
          check(`${width}px ${p}: pixel-identical to the baseline build`, r.same, r.why);
        }
      }

      // The terrain plate: Explore, then Relief (WebGL), all under the CSP.
      cur.violations.length = 0;
      cur.errors.length = 0;
      await cur.page.goto(base + "/", { waitUntil: "load" });
      await settle(cur.page);
      await cur.page.click("[data-t=explore]");
      await cur.page.waitForSelector(".tx-ui:not([hidden])", { timeout: 20000 });
      await settle(cur.page);
      const relief = cur.page.locator(".tx-modes .tx-btn", { hasText: "Relief" });
      await relief.click();
      await cur.page.waitForTimeout(2500);
      const kind = await cur.page.evaluate(() => {
        const c = document.querySelector(".tx-relief canvas, canvas.tx-relief, .terrain canvas");
        if (!c) return "none";
        try {
          return c.getContext("webgl2") || c.getContext("webgl") ? "webgl" : "2d";
        } catch {
          return "unknown";
        }
      });
      await cur.page.screenshot({ path: path.join(OUT, `${width}_terrain_relief.png`) });
      check(`${width}px terrain Explore + Relief: no CSP violations or errors (relief canvas: ${kind})`, cur.violations.length === 0 && cur.errors.length === 0 && kind !== "none", JSON.stringify({ violations: cur.violations, errors: cur.errors }).slice(0, 600));

      await cur.ctx.close();
      if (old) await old.ctx.close();
    }
    if (baseline) check(`compared ${compared} full-page screenshots against the baseline`, compared === (list.length - 1) * WIDTHS.length);

    // Positive control: an injected inline script must be blocked and reported.
    const ctl = await context(browser, 1440, true);
    await ctl.page.goto(base + "/about/", { waitUntil: "load" });
    await ctl.page.evaluate(() => {
      const s = document.createElement("script");
      s.textContent = "window.__ran = true";
      document.body.append(s);
    });
    await ctl.page.waitForTimeout(300);
    const ran = await ctl.page.evaluate(() => window.__ran === true);
    check("control: an injected inline script is blocked and reported", !ran && ctl.violations.some((v) => v.directive === "script-src-elem"), JSON.stringify(ctl.violations).slice(0, 300));
    await ctl.ctx.close();
  } catch (e) {
    check("run", false, String(e && e.stack ? e.stack : e).slice(0, 2000));
  } finally {
    await browser?.close().catch(() => undefined);
    await stopAll();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed. Screenshots in ${OUT}`);
  process.exit(failed.length ? 1 : 0);
})();
