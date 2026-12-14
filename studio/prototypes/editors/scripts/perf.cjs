/**
 * Playwright (Chromium only: WebKit/Firefox are not installed here) performance + sanity run.
 *   node scripts/perf.cjs [--mobile] [--words=25000] [--runs=1]
 * Requires `npm run build` first; serves dist/ with `vite preview` on :4174.
 * Writes test/results/perf[-mobile].json.
 */
const { chromium, devices } = require("playwright");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const MOBILE = !!args.mobile;
const WORDS = Number(args.words ?? 25000);
const EDITORS = (args.editors ?? "pm,tiptap,milkdown,textarea,codemirror").split(",");
const KEYS = 80;
const PORT = 4174;
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const r1 = (x) => Math.round(x * 10) / 10;

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://localhost:${PORT}/`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("preview server did not start");
}

async function placeCaretMiddle(page, kind) {
  if (kind === "textarea") {
    await page.evaluate(() => { const t = document.querySelector("textarea"); const m = t.value.indexOf("\n\n", t.value.length >> 1) ; t.focus(); t.setSelectionRange(m, m); t.blur(); t.focus(); });
    // scroll caret into view
    await page.keyboard.press("ArrowLeft"); await page.keyboard.press("ArrowRight");
    return;
  }
  if (kind === "codemirror") {
    await page.evaluate(() => {
      const view = window.__cm;
      const pos = view.state.doc.line(Math.floor(view.state.doc.lines / 2)).to;
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      view.focus();
    });
    return;
  }
  // rich editors: click at the end of a paragraph in the middle of the document
  const handle = await page.evaluateHandle(() => { const ps = [...document.querySelectorAll(".ProseMirror > p")]; const p = ps[Math.floor(ps.length / 2)]; p.scrollIntoView({ block: "center" }); return p; });
  const box = await handle.boundingBox();
  await page.mouse.click(box.x + box.width - 2, box.y + box.height - 6);
  await page.keyboard.press("End");
}

async function run() {
  const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort"], { cwd: path.join(__dirname, ".."), stdio: "ignore" });
  try {
    await waitForServer();
    const browser = await chromium.launch();
    const results = [];
    for (const kind of EDITORS) {
      const ctx = await browser.newContext(MOBILE ? { ...devices["Pixel 7"] } : { viewport: { width: 1400, height: 900 } });
      const page = await ctx.newPage();
      const cdp = await ctx.newCDPSession(page);
      if (MOBILE) await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      const t0 = Date.now();
      await page.goto(`http://localhost:${PORT}/?editor=${kind}&doc=long&words=${WORDS}`);
      await page.waitForFunction(() => window.__app?.ready, null, { timeout: 120000 });
      const wall = Date.now() - t0;
      const info = await page.evaluate(() => ({ words: __app.words, loadMs: __app.loadMs, chars: __app.source.length }));
      await page.waitForTimeout(500);
      await placeCaretMiddle(page, kind);
      await page.evaluate(() => (window.__app.latencies.length = 0));
      const text = "The quick brown fox jumps over the lazy dog while the survey continues. ".repeat(3).slice(0, KEYS);
      for (const ch of text) await page.keyboard.type(ch, { delay: 0 }), await page.waitForTimeout(MOBILE ? 120 : 70);
      await page.waitForTimeout(600);
      const lat = await page.evaluate(() => [...window.__app.latencies]);
      // serialization cost: median of 5 full serializations of the edited doc
      const ser = await page.evaluate(() => { const xs = []; let md = ""; for (let i = 0; i < 5; i++) { const t = performance.now(); md = __app.handle.markdown(); xs.push(performance.now() - t); } xs.sort((a, b) => a - b); return { median: xs[2], len: md.length, includesEdit: md.includes("quick brown fox") }; });
      let extra = {};
      if (kind === "pm") {
        extra = await page.evaluate(async () => {
          const ed = window.__pm;
          // full re-serialization (every block treated as edited) for comparison
          const json = ed.rich.view.state.doc.toJSON();
          const walk = (n) => { if (n.attrs && "src" in n.attrs) n.attrs.src = null; (n.content || []).forEach(walk); };
          walk(json);
          const doc = ed.rich.view.state.schema.nodeFromJSON(json);
          const xs = [];
          const conv = window.__convert;
          if (conv) for (let i = 0; i < 5; i++) { const t = performance.now(); conv.docToMarkdown(doc); xs.push(performance.now() - t); }
          xs.sort((a, b) => a - b);
          // mode switch cost
          let t = performance.now(); ed.setMode("source"); const toSource = performance.now() - t;
          ed.source.textarea.value = ed.source.textarea.value.replace("quick brown fox", "quick red fox"); ed.source.textarea.dispatchEvent(new Event("input"));
          t = performance.now(); ed.setMode("rich"); const toRich = performance.now() - t;
          const u1 = ed.undo(); const afterUndo = ed.markdown.includes("quick brown fox");
          return { fullReserializeMs: xs[2], toSourceMs: toSource, toRichMs: toRich, undoAcrossModes: u1 && afterUndo };
        });
      }
      const res = {
        editor: kind, mobile: MOBILE, ...info, wallLoadMs: wall,
        keystrokes: lat.length, p50: r1(pct(lat, 50)), p95: r1(pct(lat, 95)), max: r1(Math.max(...lat)),
        serializeMs: r1(ser.median), editPresent: ser.includesEdit, ...extra, errors: errors.slice(0, 3),
      };
      if (MOBILE) {
        res.horizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
      }
      console.log(JSON.stringify(res));
      results.push(res);
      await ctx.close();
    }
    await browser.close();
    fs.mkdirSync(path.join(__dirname, "../test/results"), { recursive: true });
    fs.writeFileSync(path.join(__dirname, `../test/results/perf${MOBILE ? "-mobile" : ""}${args.tag ? "-" + args.tag : ""}.json`), JSON.stringify(results, null, 2));
  } finally {
    server.kill();
  }
}
run().catch((e) => { console.error(e); process.exit(1); });
