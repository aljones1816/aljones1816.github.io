/**
 * Phase C adversarial review, end to end: real `wrangler dev` (workerd + local D1 on a throwaway
 * state dir) behind the real Vite dev server, driven by the preinstalled Playwright Chromium.
 *
 *   node studio/review/e2e-review.cjs [outDir]
 *
 * Each scenario named "BUG" FAILS on 6411f54 and demonstrates a finding in
 * studio/docs/REVIEW_PHASE_C.md; "PROBE" scenarios record observed behaviour.
 * Uses ports 18787 (API) and 14175 (app) so it does not collide with `npm run dev`.
 * Stops every process it starts.
 */
const { spawn, execFileSync } = require("node:child_process");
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
const APP = path.join(STUDIO, "app");
const WORKER = path.join(STUDIO, "worker");
const NM = path.join(STUDIO, "node_modules");
const OUT = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), "studio-review-e2e"));
const API_PORT = 18787;
const APP_PORT = 14175;
const BASE = `http://localhost:${APP_PORT}`;
const API = `http://127.0.0.1:${API_PORT}`;
const ENV = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
// Post-review contract (I8): the dev bypass needs a per-run token that only the Vite proxy adds
// for loopback clients. This harness plays both roles: it gives wrangler and Vite the token, and
// sends it itself on its direct API calls.
const TOKEN = require("node:crypto").randomBytes(24).toString("hex");
const TOKEN_HEADERS = { "X-Studio-Dev-Token": TOKEN };
fs.mkdirSync(OUT, { recursive: true });
const state = fs.mkdtempSync(path.join(os.tmpdir(), "studio-review-d1-"));
fs.mkdirSync(path.join(APP, "dist"), { recursive: true }); // wrangler.jsonc's assets directory must exist
const procs = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function start(name, cmd, args, opts) {
  const p = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"], detached: true });
  p.log = "";
  p.stdout.on("data", (d) => (p.log += d));
  p.stderr.on("data", (d) => (p.log += d));
  procs.add(p);
  p.on("exit", () => procs.delete(p));
  return p;
}
async function stop(p) {
  if (!p || p.exitCode !== null) return;
  const done = new Promise((r) => p.once("exit", r));
  try {
    process.kill(-p.pid, "SIGKILL");
  } catch {}
  await Promise.race([done, sleep(3000)]);
}
async function waitFor(url, ms = 60000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    try {
      if ((await fetch(url, { headers: TOKEN_HEADERS })).status < 500) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${url}`);
}
async function api(method, p, body) {
  // Phase F: writes need the same-origin Origin a browser sends.
  const origin = method === "GET" || method === "HEAD" ? {} : { Origin: API };
  const r = await fetch(API + p, { method, headers: body ? { "Content-Type": "application/json", ...TOKEN_HEADERS, ...origin } : { ...TOKEN_HEADERS, ...origin }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
let n = 0;
async function newDoc() {
  const id = `notes-review${++n}${Date.now().toString(36)}`;
  await api("POST", "/api/documents", { id, collection: "notes", source: `---\ntitle: "Review ${n}"\ndescription: "x"\ndate: 2026-12-14\ntags: []\n---\n\nStarting paragraph.\n` });
  return id;
}

const results = [];
async function scenario(name, fn) {
  try {
    const note = await fn();
    results.push({ name, pass: true, note });
    console.log(`PASS  ${name}${note ? `\n      ${note}` : ""}`);
  } catch (e) {
    results.push({ name, pass: false, error: String(e && e.message ? e.message : e) });
    console.log(`FAIL  ${name}\n      ${String(e && e.message ? e.message : e).split("\n").join("\n      ")}`);
  }
}
function assert(c, msg) {
  if (!c) throw new Error(msg);
}
const isApi = (u) => new URL(u).pathname.startsWith("/api/");
const isDraft = (u) => /\/api\/documents\/[^/]+\/draft$/.test(new URL(u).pathname);
async function openDoc(page, id, query = "") {
  await page.goto(`${BASE}/doc/${id}${query}`);
  await page.waitForSelector(".ed .pm", { timeout: 20000 });
  await page.waitForTimeout(500);
}
async function typeAtEnd(page, text, delay = 20) {
  await page.click(".ed .pm");
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text, { delay });
}
const saveState = (page) => page.getAttribute(".save[data-state]", "data-state");
const waitState = (page, s, ms = 20000) => page.waitForSelector(`.save[data-state="${s}"]`, { timeout: ms });
const bodyText = (page) => page.$eval(".ed .pm", (el) => el.textContent);

(async () => {
  let browser;
  try {
    execFileSync(process.execPath, [path.join(WORKER, "scripts/seed.ts"), "--persist", state], { cwd: WORKER, env: ENV, stdio: "pipe" });
    start("wrangler", process.execPath, [path.join(NM, "wrangler/bin/wrangler.js"), "dev", "--local", "--ip", "127.0.0.1", "--port", String(API_PORT), "--persist-to", state, "--var", "STUDIO_DEV_AUTH_BYPASS:1", "--var", `STUDIO_DEV_TOKEN:${TOKEN}`, "--show-interactive-dev-session=false"], { cwd: WORKER, env: ENV });
    await waitFor(`${API}/api/health`);
    start("vite", process.execPath, [path.join(NM, "vite/bin/vite.js"), "--port", String(APP_PORT), "--strictPort"], { cwd: APP, env: { ...ENV, VITE_STUDIO_API: "http", STUDIO_API_PORT: String(API_PORT), STUDIO_DEV_TOKEN: TOKEN } });
    await waitFor(BASE);
    browser = await playwright.chromium.launch();
    const context = () => browser.newContext({ viewport: { width: 1440, height: 900 } });

    // -------------------------------------------------------------------------------------------
    await scenario("BUG slug edited while a save is in flight: 'Saved' shown, server keeps the old slug", async () => {
      const id = await newDoc();
      const ctx = await context();
      const page = await ctx.newPage();
      let release;
      const gate = new Promise((r) => (release = r));
      let held = 0;
      await ctx.route((u) => isDraft(u), async (route) => {
        if (held++ === 0) await gate;
        await route.continue();
      });
      await openDoc(page, id, "?panel=details");
      const slug = page.locator('[data-field="slug"] input');
      await slug.fill("review-slug");
      for (let i = 0; i < 60 && !held; i++) await page.waitForTimeout(100);
      assert(held === 1, "first save (with slug review-slug) is in flight");
      await slug.press("End");
      await slug.type("-final", { delay: 30 }); // the author finishes typing the slug
      release();
      await waitState(page, "saved", 20000);
      await page.waitForTimeout(3000); // give any follow-up save every chance
      const st = await saveState(page);
      const server = await api("GET", `/api/documents/${id}`);
      const shown = await slug.inputValue();
      await ctx.close();
      assert(st === "saved", `state ${st}`);
      assert(server.slug === shown, `UI shows "Saved" with slug "${shown}", but the server has slug "${server.slug}"`);
    });

    // -------------------------------------------------------------------------------------------
    await scenario("BUG IndexedDB unavailable + expired session: UI says changes are kept on this device; a reload loses them", async () => {
      const id = await newDoc();
      const ctx = await context();
      // e.g. a browser/profile where IndexedDB is disabled or throws (some private modes, storage
      // blocked by policy): localStore() silently falls back to memory.
      await ctx.addInitScript(() => Object.defineProperty(window, "indexedDB", { value: undefined, configurable: true }));
      await ctx.route((u) => isDraft(u), (route) => route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"unauthenticated"}' }));
      const page = await ctx.newPage();
      await openDoc(page, id);
      await typeAtEnd(page, " A paragraph written after the session expired.");
      await waitState(page, "failed", 20000);
      const banner = await page.textContent(".ed-banner-slot .banner");
      const durable = await page.evaluate(() => window.__studio?.store?.durable);
      await page.reload();
      await page.waitForSelector(".ed .pm");
      await page.waitForTimeout(1500);
      const recovered = (await bodyText(page)).includes("after the session expired") || !!(await page.$('[data-banner="recovery"]'));
      await ctx.close();
      assert(!/kept on this device/i.test(banner) || recovered, `banner said: "${banner.trim()}" (store.durable=${durable}); after reload the paragraph is gone and no recovery is offered`);
    });

    // -------------------------------------------------------------------------------------------
    await scenario("BUG IndexedDB writes fail (quota): leave-confirm promises recovery that never comes", async () => {
      const id = await newDoc();
      const ctx = await context();
      await ctx.addInitScript(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...a) {
          if (this.name === "journal") throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
          return put.apply(this, a);
        };
      });
      await ctx.route((u) => isApi(u) && isDraft(u), (r) => r.abort("internetdisconnected"));
      const page = await ctx.newPage();
      let dialog = "";
      page.on("dialog", (d) => ((dialog = d.message()), d.accept()));
      await openDoc(page, id);
      await typeAtEnd(page, " Offline paragraph on a full disk.");
      await waitState(page, "offline", 20000);
      await page.click('a[href="/library"], a[href^="/collection/"]');
      await page.waitForTimeout(1500);
      await ctx.unroute((u) => isApi(u) && isDraft(u));
      await openDoc(page, id);
      await page.waitForTimeout(1500);
      const offered = !!(await page.$('[data-banner="recovery"]')) || (await bodyText(page)).includes("Offline paragraph");
      await ctx.close();
      assert(offered, `leave dialog said: "${dialog}"; on reopening, nothing is offered: the paragraph is lost`);
    });

    // -------------------------------------------------------------------------------------------
    await scenario("BUG take-over while the owner's saves fail: owner is told 'Your changes here were saved first'", async () => {
      const id = await newDoc();
      const ctx = await context();
      await ctx.route((u) => isDraft(u), (r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"error":"unavailable","message":"Service unavailable."}' }));
      const a = await ctx.newPage();
      await openDoc(a, id);
      await typeAtEnd(a, " Owner's unsaved paragraph.");
      await waitState(a, "failed", 20000);
      const b = await ctx.newPage();
      await openDoc(b, id);
      await b.waitForSelector('[data-banner="tabs"]');
      await b.click("[data-takeover]");
      await a.waitForSelector('[data-banner="tabs"]', { timeout: 15000 });
      const aBanner = await a.textContent('[data-banner="tabs"]');
      await b.waitForTimeout(1000);
      const bOffered = !!(await b.$('[data-banner="recovery"]'));
      const server = await api("GET", `/api/documents/${id}`);
      await ctx.close();
      const note = `taker was offered recovery of the owner's text: ${bOffered}`;
      assert(!(/saved first/i.test(aBanner) && !server.source.includes("Owner's unsaved paragraph")), `owner banner: "${aBanner.trim()}" but the server does not have the paragraph (${note})`);
      return note;
    });

    // -------------------------------------------------------------------------------------------
    for (const [label, wait, beforeUnload] of [
      ["close at once", 0, false],
      ["close 150 ms after the last key", 150, false],
      ["close 150 ms after the last key, beforeunload accepted", 150, true],
      ["close 600 ms after the last key (journal debounce passed)", 600, false],
    ]) {
      await scenario(`PROBE pagehide flush: type offline, ${label}, reopen`, async () => {
        const id = await newDoc();
        const ctx = await context();
        await ctx.route((u) => isDraft(u), (r) => r.abort("internetdisconnected"));
        const a = await ctx.newPage();
        a.on("dialog", (d) => d.accept());
        await openDoc(a, id);
        await typeAtEnd(a, " Typed right before closing.", 5);
        if (wait) await a.waitForTimeout(wait);
        await a.close({ runBeforeUnload: beforeUnload });
        if (beforeUnload) await sleep(1000);
        const b = await ctx.newPage();
        await openDoc(b, id);
        await b.waitForTimeout(1000);
        const offered = !!(await b.$('[data-banner="recovery"]'));
        // Post-fix: pagehide also sends the text with fetch keepalive (M2). A keepalive request sent
        // while the page unloads can escape Playwright's route() and reach the server; then the
        // server holds the text and the journal entry is rightly cleared instead of offered.
        const saved = (await api("GET", `/api/documents/${id}`)).source.includes("Typed right before closing.");
        await ctx.close();
        assert(offered || saved, "the keystrokes before closing the tab were neither journaled nor saved");
        return offered ? "recovery offered" : "saved by the keepalive request";
      });
    }

    // -------------------------------------------------------------------------------------------
    for (let round = 1; round <= 3; round++)
    await scenario(`BUG two tabs opened at the same moment: exactly one editor (round ${round})`, async () => {
      const id = await newDoc();
      const ctx = await context();
      const [a, b] = await Promise.all([ctx.newPage(), ctx.newPage()]);
      await Promise.all([openDoc(a, id), openDoc(b, id)]);
      const ro = [!!(await a.$('[data-banner="tabs"]')), !!(await b.$('[data-banner="tabs"]'))];
      await ctx.close();
      assert(ro.filter(Boolean).length === 1, `read-only flags: ${ro}`);
      return `read-only flags ${ro}`;
    });
  } catch (e) {
    console.error("setup failed:", e);
    results.push({ name: "setup", pass: false, error: String(e && e.stack ? e.stack : e) });
  } finally {
    await browser?.close().catch(() => {});
    for (const p of [...procs]) await stop(p);
    fs.rmSync(state, { recursive: true, force: true });
    fs.writeFileSync(path.join(OUT, "review-results.json"), JSON.stringify(results, null, 2));
    const failed = results.filter((r) => !r.pass).length;
    console.log(`\n${results.length - failed}/${results.length} passed (BUG scenarios are expected to fail on 6411f54).`);
    process.exit(failed ? 1 : 0);
  }
})();
