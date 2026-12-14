/**
 * Phase C end-to-end: real `wrangler dev` (workerd + local D1, seeded from src/content) behind the
 * real Vite dev server, driven by the preinstalled Playwright Chromium.
 *
 *   node scripts/e2e-persistence.cjs [shotsDir]
 *
 * Starts both servers on a throwaway D1 state directory, runs the scenarios, writes screenshots
 * (deviceScaleFactor 2) and results.json to shotsDir, and stops every process it started.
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

const APP = path.resolve(__dirname, "..");
const WORKER = path.resolve(APP, "../worker");
const NM = path.resolve(APP, "../node_modules");
const OUT = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), "studio-e2e"));
const API_PORT = 8787;
const APP_PORT = 4175;
const BASE = `http://localhost:${APP_PORT}`;
const API = `http://127.0.0.1:${API_PORT}`;
const ENV = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
fs.mkdirSync(OUT, { recursive: true });

const state = fs.mkdtempSync(path.join(os.tmpdir(), "studio-e2e-d1-"));
const procs = new Set();
let worker = null;

function start(name, cmd, args, opts) {
  const p = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"], detached: true });
  p.log = "";
  p.stdout.on("data", (d) => (p.log += d));
  p.stderr.on("data", (d) => (p.log += d));
  p.name = name;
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(url, ms = 60000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${url}`);
}
async function startWorker() {
  worker = start("wrangler", process.execPath, [path.join(NM, "wrangler/bin/wrangler.js"), "dev", "--local", "--ip", "127.0.0.1", "--port", String(API_PORT), "--persist-to", state, "--var", "STUDIO_DEV_AUTH_BYPASS:1", "--show-interactive-dev-session=false"], { cwd: WORKER, env: ENV });
  await waitFor(`${API}/api/health`);
}
async function api(method, p, body) {
  const r = await fetch(API + p, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}

const results = [];
async function scenario(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - t0 });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, pass: false, ms: Date.now() - t0, error: String(e && e.stack ? e.stack : e) });
    console.log(`FAIL  ${name}\n      ${String(e && e.message ? e.message : e).split("\n").join("\n      ")}`);
  }
}
function assert(c, msg) {
  if (!c) throw new Error(msg);
}

// ---------------------------------------------------------------- page helpers

/** Record every save state the page shows, with time, so "no false Saved" can be checked. */
const RECORDER = `
  window.__states = [];
  new MutationObserver(() => {
    const el = document.querySelector('.save[data-state]');
    const s = el && el.getAttribute('data-state');
    const last = window.__states[window.__states.length - 1];
    if (s && (!last || last.s !== s)) window.__states.push({ s, t: Date.now() });
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-state'] });
`;

async function newContext(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: "reduce" });
  await ctx.addInitScript(RECORDER);
  return ctx;
}
async function openDoc(page, id, query = "") {
  await page.goto(`${BASE}/doc/${id}${query}`);
  await page.waitForSelector(".ed .pm", { timeout: 20000 });
  await page.waitForTimeout(400); // tab-ownership handshake
}
async function typeAtEnd(page, text, delay = 25) {
  await page.click(".ed .pm");
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text, { delay });
}
const saveState = (page) => page.getAttribute(".save[data-state]", "data-state");
async function waitState(page, s, ms = 20000) {
  await page.waitForSelector(`.save[data-state="${s}"]`, { timeout: ms });
}
const bodyText = (page) => page.$eval(".ed .pm", (el) => el.textContent);
async function shot(page, name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
}

// ---------------------------------------------------------------- run

(async () => {
  let vite;
  let browser;
  try {
    execFileSync(process.execPath, [path.join(WORKER, "scripts/seed.ts"), "--persist", state], { cwd: WORKER, env: ENV, stdio: "pipe" });
    await startWorker();
    vite = start("vite", process.execPath, [path.join(NM, "vite/bin/vite.js"), "--port", String(APP_PORT), "--strictPort"], { cwd: APP, env: { ...ENV, VITE_STUDIO_API: "http", STUDIO_API_PORT: String(API_PORT) } });
    await waitFor(BASE);
    browser = await playwright.chromium.launch();

    // 1 ------------------------------------------------------------------------------------------
    await scenario("type, wait, reload: content persists", async () => {
      const ctx = await newContext(browser);
      const page = await ctx.newPage();
      await openDoc(page, "notes-make-retries-safe");
      assert((await saveState(page)) === "saved", "opens saved");
      await typeAtEnd(page, " Persistence check one.");
      await waitState(page, "saved");
      const server = await api("GET", "/api/documents/notes-make-retries-safe");
      assert(server.source.includes("Persistence check one."), "server has the text");
      await page.reload();
      await page.waitForSelector(".ed .pm");
      assert((await bodyText(page)).includes("Persistence check one."), "text survives reload");
      assert(!(await page.$('[data-banner="recovery"]')), "no recovery prompt after a clean save");
      await ctx.close();
    });

    // 2 ------------------------------------------------------------------------------------------
    await scenario("network dies mid-typing, reload offline: recovery offered, restored, saved when back", async () => {
      const ctx = await newContext(browser);
      const page = await ctx.newPage();
      await openDoc(page, "notes-architecture-follows-ownership");
      await typeAtEnd(page, " Before the outage.");
      await waitState(page, "saved");
      // Only the API: Vite serves modules from /src/api/*.ts, which must keep loading.
      const isApi = (u) => new URL(u).pathname.startsWith("/api/");
      await ctx.route(isApi, (r) => r.abort("internetdisconnected"));
      await typeAtEnd(page, " Written during the outage, part one.");
      await page.waitForTimeout(2500);
      const s = await saveState(page);
      assert(s === "offline", `state is offline, got ${s}`);
      await typeAtEnd(page, " Part two, still offline.");
      await page.waitForTimeout(800); // journal debounce
      await shot(page, "offline-state");
      await page.reload();
      await page.waitForSelector('[data-banner="recovery"]', { timeout: 20000 });
      assert(await page.$('[data-banner="cached"]'), "opened from the device's cached copy");
      assert(!(await bodyText(page)).includes("Part two"), "recovered text is not applied before the author chooses");
      await shot(page, "recovery-prompt");
      await page.click('[data-banner="recovery"] button:has-text("Compare")');
      await page.waitForSelector(".revview:not([hidden])");
      await shot(page, "recovery-compare");
      await page.click('[data-recovery="restore"]');
      assert((await bodyText(page)).includes("Part two, still offline."), "restored text in the editor");
      await page.waitForTimeout(1500);
      assert((await saveState(page)) !== "saved", "not saved while offline");
      await ctx.unroute(isApi);
      await page.click(".save[data-state]"); // Retry now (else the backoff retry gets it)
      await waitState(page, "saved", 40000);
      const server = await api("GET", "/api/documents/notes-architecture-follows-ownership");
      assert(server.source.includes("Written during the outage, part one. Part two, still offline."), "server has the recovered text");
      const local = await page.evaluate(() => window.__studio.store.get("notes-architecture-follows-ownership"));
      assert(!local, "journal cleared after the confirmed save");
      await ctx.close();
    });

    // 3 ------------------------------------------------------------------------------------------
    await scenario("worker killed mid-save: never a false Saved; saves after restart", async () => {
      const ctx = await newContext(browser);
      const page = await ctx.newPage();
      await openDoc(page, "notes-long-running-etl-servers");
      let release;
      const gate = new Promise((r) => (release = r));
      let held = 0;
      await ctx.route("**/api/documents/*/draft", async (route) => {
        held++;
        await gate; // the request is in flight while the worker dies
        await route.continue().catch(() => route.abort());
      });
      await typeAtEnd(page, " Typed just before the crash.");
      for (let i = 0; i < 60 && !held; i++) await page.waitForTimeout(100);
      assert(held > 0, "save request started");
      assert((await saveState(page)) === "saving", "saving while in flight");
      const killedAt = Date.now();
      await stop(worker);
      release();
      await page.waitForTimeout(4000);
      const during = await page.evaluate((t) => window.__states.filter((x) => x.t >= t).map((x) => x.s), killedAt);
      assert(!during.includes("saved"), `no Saved while the worker is down (saw ${during.join(",")})`);
      const s = await saveState(page);
      assert(s === "failed" || s === "offline", `failed/offline after the crash, got ${s}`);
      await shot(page, "worker-down-save-failed");
      await ctx.unroute("**/api/documents/*/draft");
      await startWorker();
      await waitState(page, "saved", 45000);
      const server = await api("GET", "/api/documents/notes-long-running-etl-servers");
      assert(server.source.includes("Typed just before the crash."), "server has the text after restart");
      const revs = await api("GET", "/api/documents/notes-long-running-etl-servers/revisions");
      assert(revs.filter((r) => r.kind === "autosave").length === 1, "exactly one autosave revision (no duplicate from the retry)");
      await ctx.close();
    });

    // 4 ------------------------------------------------------------------------------------------
    await scenario("two tabs, same browser: second is read-only; take over hands editing across safely", async () => {
      const ctx = await newContext(browser);
      const a = await ctx.newPage();
      await openDoc(a, "projects-" + (await firstSlug("projects")));
      const id = new URL(a.url()).pathname.split("/")[2];
      await typeAtEnd(a, " Tab A was here.");
      const b = await ctx.newPage();
      await openDoc(b, id);
      await b.waitForSelector('[data-banner="tabs"]');
      await shot(b, "two-tabs-readonly");
      const before = await bodyText(b);
      await b.click(".ed .pm");
      await b.keyboard.type("SHOULD NOT APPEAR");
      assert((await bodyText(b)) === before, "read-only tab ignores typing");
      await b.click("[data-takeover]");
      await b.waitForSelector('[data-banner="tabs"]', { state: "detached", timeout: 10000 });
      await a.waitForSelector('[data-banner="tabs"]');
      assert((await bodyText(b)).includes("Tab A was here."), "taker loaded tab A's saved text");
      await typeAtEnd(b, " Then tab B.");
      await waitState(b, "saved");
      const server = await api("GET", `/api/documents/${id}`);
      assert(server.source.includes("Tab A was here. Then tab B."), "both tabs' text, in order, on the server");
      await ctx.close();
    });

    // 5 ------------------------------------------------------------------------------------------
    await scenario("two windows without tab coordination: stale save is a conflict; keep mine keeps both", async () => {
      // Separate contexts share no BroadcastChannel and no IndexedDB (like two devices).
      const c1 = await newContext(browser);
      const c2 = await newContext(browser);
      const a = await c1.newPage();
      const b = await c2.newPage();
      const id = "workbench-" + (await firstSlug("workbench"));
      await openDoc(a, id);
      await openDoc(b, id);
      assert(!(await b.$('[data-banner="tabs"]')), "no coordination across devices");
      await typeAtEnd(a, " Device A edit.");
      await waitState(a, "saved");
      await typeAtEnd(b, " Device B edit.");
      await b.waitForSelector(".save[data-state='conflict']", { timeout: 20000 });
      let server = await api("GET", `/api/documents/${id}`);
      assert(server.source.includes("Device A edit.") && !server.source.includes("Device B edit."), "no silent overwrite");
      await b.click('.banner button:has-text("Compare")');
      await b.waitForSelector(".revview:not([hidden]) ins");
      await shot(b, "conflict-compare");
      await b.click('.banner button:has-text("Keep mine")');
      await waitState(b, "saved");
      server = await api("GET", `/api/documents/${id}`);
      assert(server.source.includes("Device B edit.") && !server.source.includes("Device A edit."), "B's text is current");
      const revs = await api("GET", `/api/documents/${id}/revisions`);
      const sources = await Promise.all(revs.map((r) => api("GET", `/api/documents/${id}/revisions/${r.id}`).then((x) => x.source)));
      assert(sources.some((s) => s.includes("Device A edit.")), "A's version is in history");
      assert(sources.some((s) => s.includes("Device B edit.")), "B's version is in history");
      assert(revs[0].kind === "checkpoint" && revs[0].note === "Kept after a conflict", "kept copy is a named version");
      await b.click('button[aria-label="Revision history"]');
      await b.waitForSelector(".hist__item");
      await b.waitForTimeout(300);
      await shot(b, "history-real-revisions");
      await c1.close();
      await c2.close();
    });

    // 6 ------------------------------------------------------------------------------------------
    await scenario("restore an old revision: new revision on top, history intact", async () => {
      const ctx = await newContext(browser);
      const page = await ctx.newPage();
      const id = "notes-make-retries-safe";
      const before = await api("GET", `/api/documents/${id}/revisions`);
      const imported = before.find((r) => r.kind === "import");
      await openDoc(page, id, "?panel=history");
      await page.waitForSelector(`[data-rev="${imported.id}"]`);
      await page.click(`[data-rev="${imported.id}"]`);
      await page.waitForSelector(`[data-restore="${imported.id}"]`);
      await shot(page, "history-compare-revision");
      await page.click(`[data-restore="${imported.id}"]`);
      await page.waitForFunction(() => !document.querySelector(".revview:not([hidden])"));
      await waitState(page, "saved");
      const after = await api("GET", `/api/documents/${id}/revisions`);
      assert(after.length === before.length + 1, `one new revision (${before.length} → ${after.length})`);
      assert(after[0].kind === "restore" && /Restored from version 1/.test(after[0].note), "restore revision on top");
      for (const r of before) assert(after.some((x) => x.id === r.id), `revision ${r.id} still there`);
      const doc = await api("GET", `/api/documents/${id}`);
      const original = fs.readFileSync(path.resolve(APP, "../../src/content/notes/make-retries-safe.md"), "utf8");
      assert(doc.source === original, "content equals the imported file again, byte for byte");
      assert(doc.status === "published", "restored to the published text → status published");
      assert(!(await bodyText(page)).includes("Persistence check one."), "editor shows the restored text");
      await ctx.close();
    });

    // 7 ------------------------------------------------------------------------------------------
    await scenario("save a named version from the history panel", async () => {
      const ctx = await newContext(browser);
      const page = await ctx.newPage();
      const id = "notes-make-retries-safe";
      await openDoc(page, id, "?panel=history");
      await page.waitForSelector(".savever input");
      await page.fill(".savever input", "Before the big edit");
      await page.click('.savever button[type="submit"]');
      await page.waitForSelector('.hist__note:has-text("Before the big edit")');
      const revs = await api("GET", `/api/documents/${id}/revisions`);
      assert(revs[0].kind === "checkpoint" && revs[0].note === "Before the big edit", "checkpoint recorded");
      await shot(page, "history-named-version");
      await ctx.close();
    });
  } catch (e) {
    console.error("e2e setup failed:", e);
    results.push({ name: "setup", pass: false, error: String(e && e.stack ? e.stack : e) });
  } finally {
    await browser?.close().catch(() => {});
    for (const p of [...procs]) await stop(p);
    fs.rmSync(state, { recursive: true, force: true });
    fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
    const failed = results.filter((r) => !r.pass).length;
    console.log(`\n${results.length - failed}/${results.length} scenarios passed. Screenshots: ${OUT}`);
    process.exit(failed ? 1 : 0);
  }
})();

async function firstSlug(collection) {
  const list = await api("GET", `/api/documents?collection=${collection}&sort=title`);
  return list[0].slug;
}
