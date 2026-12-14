/**
 * Mobile sanity in Chromium with Pixel 7 emulation (WebKit is not installed in this environment,
 * so iOS Safari is NOT covered). Requires `npm run build`. Writes test/results/mobile.json and
 * screenshots to test/results/.
 */
const { chromium, devices } = require("playwright");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const PORT = 4174;
const RES = path.join(__dirname, "../test/results");

(async () => {
  const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort"], { cwd: path.join(__dirname, ".."), stdio: "ignore" });
  const checks = [];
  const check = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail }); console.log(ok ? "PASS" : "FAIL", name, detail ?? ""); };
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://localhost:${PORT}/`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ ...devices["Pixel 7"] });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`http://localhost:${PORT}/?editor=pm&doc=specimen`);
    await page.waitForFunction(() => window.__app?.ready);
    const vw = await page.evaluate(() => innerWidth);
    check("no horizontal overflow (rich)", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

    // tap at the end of the first paragraph, new line, slash menu
    const p = page.locator(".ProseMirror > p").first();
    const box = await p.boundingBox();
    await page.touchscreen.tap(box.x + box.width - 4, box.y + box.height - 6);
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    const menu = page.locator(".slash-menu");
    await menu.waitFor({ timeout: 3000 });
    const mb = await menu.boundingBox();
    check("slash menu opens on '/'", !!mb);
    check("slash menu fits the viewport width", mb && mb.x >= 0 && mb.x + mb.width <= vw + 1, mb && `${Math.round(mb.x)}+${Math.round(mb.width)} of ${vw}`);
    const itemH = await page.evaluate(() => Math.min(...[...document.querySelectorAll(".slash-menu__item")].map((e) => e.getBoundingClientRect().height)));
    check("slash menu items are >= 44px tall", itemH >= 44, `${itemH}px`);
    await page.keyboard.type("pull");
    const opts = await page.locator(".slash-menu__item").count();
    check("typing filters the menu", opts === 1, `${opts} items`);
    // tap the option, as on a phone
    const ob = await page.locator(".slash-menu__item").first().boundingBox();
    await page.touchscreen.tap(ob.x + 10, ob.y + 10);
    await page.waitForTimeout(200);
    check("tapping an option inserts the block", (await page.locator(".pm-directive--pullquote").count()) >= 1);
    await page.screenshot({ path: path.join(RES, "mobile-pm-rich.png") });

    const btnH = await page.evaluate(() => Math.min(...[...document.querySelectorAll(".pm-directive__bar button")].map((b) => b.getBoundingClientRect().height)));
    check("node-view buttons >= 32px tall (WCAG 2.5.8 needs 24px)", btnH >= 32, `${btnH}px`);

    // source mode round trip on touch
    await page.locator("#mode").tap();
    await page.locator("textarea").waitFor();
    check("source mode shows the textarea", await page.locator("textarea").isVisible());
    check("no horizontal overflow (source)", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    const overlayAligned = await page.evaluate(() => {
      const ta = document.querySelector("textarea"), ov = document.querySelector(".src-editor__overlay");
      return Math.abs(ta.scrollHeight - ov.scrollHeight) <= 2;
    });
    check("highlight overlay wraps exactly like the textarea", overlayAligned);
    await page.locator("textarea").tap();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\n\nTyped in source mode on a phone.");
    await page.screenshot({ path: path.join(RES, "mobile-pm-source.png") });
    await page.locator("#mode").tap();
    await page.waitForTimeout(200);
    check("source edit appears in rich mode", (await page.locator(".ProseMirror").innerText()).includes("Typed in source mode on a phone."));
    check("no page errors", errors.length === 0, errors.join("; "));
    await ctx.close();

    // rendered components with the site's CSS + proposed components.css
    const repo = path.resolve(__dirname, "../../../..");
    const html = fs.readFileSync(path.join(RES, "directives.html"), "utf8");
    const css = fs.readFileSync(path.join(repo, "src/styles/global.css"), "utf8") + fs.readFileSync(path.join(__dirname, "../../../packages/render/styles/components.css"), "utf8");
    const pageHtml = `<!doctype html><base href="http://studio.invalid/"><meta name=viewport content="width=device-width,initial-scale=1"><style>${css}</style><body><main style="padding:0 var(--page-margin)"><div class="prose note__prose" style="max-width:var(--measure);margin:0 auto">${html}</div></main>`;
    for (const [label, opts] of [["mobile", devices["Pixel 7"]], ["desktop", { viewport: { width: 1400, height: 1000 } }]]) {
      const c = await browser.newContext(opts);
      const pg = await c.newPage();
      await pg.route("**/*", (r) => (r.request().url().startsWith("data:") ? r.continue() : r.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 3"><rect width="4" height="3" fill="#d2d9cb"/></svg>' })));
      await pg.setContent(pageHtml);
      await pg.waitForTimeout(300);
      check(`rendered components: no horizontal overflow (${label})`, await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), await pg.evaluate(() => `${document.documentElement.scrollWidth} vs ${innerWidth}`));
      if (label === "mobile") {
        check("compare stacks on phones", await pg.evaluate(() => { const [a, b] = document.querySelectorAll(".compare__item"); return b.getBoundingClientRect().top > a.getBoundingClientRect().bottom - 1; }));
        check("inset image stacks above its prose on phones", await pg.evaluate(() => { const m = document.querySelector(".inset__media"), t = document.querySelector(".inset__body"); return t.getBoundingClientRect().top >= m.getBoundingClientRect().bottom - 1; }));
      } else {
        check("wide figure breaks out of the measure on desktop", await pg.evaluate(() => document.querySelector(".figure--wide").getBoundingClientRect().width > document.querySelector(".prose").getBoundingClientRect().width + 50));
      }
      await pg.screenshot({ path: path.join(RES, `components-${label}.png`), fullPage: true });
      await c.close();
    }
    await browser.close();
  } finally {
    server.kill();
    fs.writeFileSync(path.join(RES, "mobile.json"), JSON.stringify(checks, null, 2));
    const failed = checks.filter((c) => !c.ok).length;
    console.log(`${checks.length - failed}/${checks.length} mobile checks passed`);
    process.exitCode = failed ? 1 : 0;
  }
})();
