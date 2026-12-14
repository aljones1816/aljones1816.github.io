/**
 * Phase B screenshots and accessibility checks.
 *   node scripts/shots.cjs [outDir] [--only=name,name] [--base=http://localhost:4175]
 * Needs the dev or preview server running. Uses the preinstalled Playwright Chromium and the
 * dev-only axe-core package. Writes PNGs (deviceScaleFactor 2) and axe-results.json to outDir.
 */
const path = require("node:path");
const fs = require("node:fs");
let playwright;
try {
  playwright = require("playwright");
} catch {
  playwright = require("/opt/node-tools/node_modules/playwright");
}
const AXE = require.resolve("axe-core/axe.min.js");

const args = process.argv.slice(2);
const OUT = path.resolve(args.find((a) => !a.startsWith("--")) ?? "shots");
const ONLY = (args.find((a) => a.startsWith("--only=")) ?? "").slice(7).split(",").filter(Boolean);
const BASE = (args.find((a) => a.startsWith("--base=")) ?? "--base=http://localhost:4175").slice(7);
const SCALE = Number((args.find((a) => a.startsWith("--scale=")) ?? "--scale=2").slice(8));
fs.mkdirSync(OUT, { recursive: true });

const desktop = { width: 1440, height: 900 };
const phone = { width: 390, height: 844, isMobile: true, hasTouch: true };

async function scrollTo(page, selector, offset = 120) {
  await page.evaluate(
    ([sel, off]) => {
      const el = document.querySelector(sel);
      const sc = document.querySelector(".ed-scroll");
      if (!el || !sc) return;
      sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - off;
    },
    [selector, offset],
  );
  await page.waitForTimeout(250);
}

/** Put the caret at the end of the nth top-level paragraph of the body. */
async function caretInParagraph(page, n) {
  await page.evaluate((i) => {
    const p = document.querySelectorAll(".writing > p")[i];
    const r = document.createRange();
    r.selectNodeContents(p);
    r.collapse(false);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
    document.querySelector(".writing").focus();
  }, n);
  await page.waitForTimeout(150);
}

const SHOTS = [
  {
    name: "01-library",
    vp: desktop,
    url: "/writing?reset",
  },
  {
    name: "02-editor-rich",
    vp: { width: 1440, height: 1100 },
    url: "/doc/workbench-living-terrain?reset",
    run: async (page) => {
      await page.waitForSelector(".block--figure .img img");
      await page.waitForTimeout(400);
      await scrollTo(page, ".writing > p:nth-of-type(2)", 40);
      // caret in the figure caption: shows the block frame and its layout controls
      await page.evaluate(() => {
        const cap = document.querySelector(".block--figure .block__content > p:last-child");
        const r = document.createRange();
        r.selectNodeContents(cap);
        r.collapse(false);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        document.querySelector(".writing").focus();
      });
      await page.waitForTimeout(300);
    },
  },
  {
    name: "03-slash-menu",
    vp: desktop,
    url: "/doc/workbench-living-terrain",
    run: async (page) => {
      await page.waitForSelector(".writing");
      await scrollTo(page, ".writing > h2", 260);
      await page.evaluate(() => {
        const p = document.querySelector(".writing > h2").previousElementSibling;
        const r = document.createRange();
        r.selectNodeContents(p);
        r.collapse(false);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        document.querySelector(".writing").focus();
      });
      await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      await page.waitForSelector(".slash");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.waitForTimeout(300);
    },
  },
  {
    name: "04-selection-toolbar",
    vp: desktop,
    url: "/doc/notes-make-retries-safe",
    run: async (page) => {
      await page.waitForSelector(".writing");
      await page.evaluate(() => {
        const p = document.querySelectorAll(".writing > p")[1];
        const t = p.firstChild;
        const r = document.createRange();
        r.setStart(t, 0);
        r.setEnd(t, 34);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        document.querySelector(".writing").focus();
      });
      await page.waitForTimeout(400);
    },
  },
  {
    name: "05-source-mode",
    vp: desktop,
    url: "/doc/workbench-living-terrain/source",
    run: async (page) => {
      await page.waitForSelector(".src-editor");
      await page.waitForTimeout(300);
    },
  },
  {
    name: "06-preview-desktop",
    vp: desktop,
    url: "/doc/workbench-living-terrain/preview",
    run: async (page) => {
      await page.waitForSelector(".pv__frame");
      await page.waitForTimeout(1200);
      await page.frameLocator(".pv__frame").locator(".prose figure").first().waitFor();
      await page.evaluate(() => document.querySelector(".pv__frame").contentWindow.scrollTo(0, 0));
      await page.waitForTimeout(300);
    },
  },
  {
    name: "07-preview-mobile",
    vp: desktop,
    url: "/doc/workbench-living-terrain/preview?width=mobile",
    run: async (page) => {
      await page.waitForSelector(".pv__frame");
      await page.waitForTimeout(1200);
      await page.evaluate(() => document.querySelector(".pv__frame").contentWindow.scrollTo(0, 980));
      await page.waitForTimeout(400);
    },
  },
  {
    name: "08-metadata-panel",
    vp: desktop,
    url: "/doc/notes-make-retries-safe?panel=details",
    run: async (page) => {
      await page.waitForSelector(".insp__fields");
      const slug = page.locator('[data-field="slug"] input');
      await slug.fill("Make Retries Safe");
      await page.locator('[data-field="updated"] input').fill("2026-05-20");
      await page.locator('[data-field="updated"] input').dispatchEvent("change");
      await page.waitForTimeout(500);
      await page.locator(".insp__panel").first().evaluate((e) => (e.scrollTop = 0));
    },
  },
  {
    name: "09-publish-checklist",
    vp: desktop,
    url: "/doc/notes-untitled-draft",
    run: async (page) => {
      await page.waitForSelector(".ed-publish");
      await page.click(".ed-publish");
      await page.waitForSelector(".chk-list", { timeout: 8000 });
      await page.waitForTimeout(400);
    },
  },
  {
    name: "10-publish-review",
    vp: desktop,
    url: "/doc/workbench-living-terrain",
    run: async (page) => {
      await page.waitForSelector(".ed-publish");
      await page.click(".ed-publish");
      await page.waitForSelector(".pub__details", { timeout: 8000 });
      await page.click(".pub__details summary");
      await page.waitForTimeout(400);
    },
  },
  {
    name: "11-publish-progress",
    vp: desktop,
    url: "/doc/workbench-living-terrain",
    run: async (page) => {
      await page.waitForSelector(".ed-publish");
      await page.click(".ed-publish");
      await page.waitForSelector(".pub__actions .btn--primary:not([disabled])", { timeout: 8000 });
      await page.click(".pub__actions .btn--primary");
      await page.waitForSelector(".step--active", { timeout: 8000 });
      await page.waitForFunction(() => document.querySelector(".step--active .step__label")?.textContent?.includes("Commit"), null, { timeout: 15000 });
      await page.waitForTimeout(200);
    },
    axe: false,
  },
  {
    name: "12-publish-failed",
    vp: desktop,
    url: "/doc/workbench-living-terrain?sim=publish-fail",
    run: async (page) => {
      await page.waitForSelector(".ed-publish");
      await page.click(".ed-publish");
      await page.waitForSelector(".pub__actions .btn--primary:not([disabled])", { timeout: 8000 });
      await page.click(".pub__actions .btn--primary");
      await page.waitForSelector(".pub__fail", { timeout: 20000 });
      await page.waitForTimeout(300);
    },
  },
  {
    name: "13-revision-history",
    vp: desktop,
    url: "/doc/workbench-living-terrain?reset&panel=history",
    run: async (page) => {
      await page.waitForSelector(".hist__item");
      await page.locator(".hist__item").nth(3).click();
      await page.waitForSelector(".revview__doc");
      await page.waitForTimeout(300);
    },
  },
  {
    name: "14-focus-mode",
    vp: desktop,
    url: "/doc/notes-make-retries-safe",
    run: async (page) => {
      await page.waitForSelector(".writing");
      await page.click(".ed-head__tools [aria-label='Focus mode']");
      await page.waitForTimeout(200);
      await scrollTo(page, ".writing > h2", 200);
      await caretInParagraph(page, 4);
      await page.waitForTimeout(600);
    },
  },
  {
    name: "15-save-states",
    vp: { width: 1440, height: 1400 },
    url: "/_states",
  },
  {
    name: "16-conflict",
    vp: desktop,
    url: "/doc/notes-architecture-follows-ownership?sim=conflict",
    run: async (page) => {
      await page.waitForSelector(".writing");
      await caretInParagraph(page, 1);
      await page.keyboard.type(" Draft sentence.");
      await page.waitForSelector(".banner--error", { timeout: 8000 });
      await page.waitForTimeout(200);
    },
  },
  {
    name: "17-overview",
    vp: desktop,
    url: "/",
  },
  {
    name: "18-empty-scratchpad",
    vp: desktop,
    url: "/scratchpad",
  },
  {
    name: "20-mobile-library",
    vp: phone,
    url: "/writing?reset",
  },
  {
    name: "21-mobile-editor",
    vp: phone,
    url: "/doc/workbench-living-terrain",
    run: async (page) => {
      await page.waitForSelector(".writing");
      await caretInParagraph(page, 0);
      await page.waitForTimeout(400);
    },
  },
  {
    name: "22-mobile-slash",
    vp: phone,
    url: "/doc/workbench-living-terrain",
    run: async (page) => {
      await page.waitForSelector(".writing");
      await caretInParagraph(page, 0);
      await page.locator(".fmt__btn--insert").tap();
      await page.waitForSelector(".slash--sheet");
      await page.waitForTimeout(400);
    },
  },
  {
    name: "23-mobile-drawer",
    vp: phone,
    url: "/writing",
    run: async (page) => {
      await page.locator("[data-menu-btn]").first().tap();
      await page.waitForTimeout(400);
    },
  },
  {
    name: "24-theme-deep-ink",
    vp: desktop,
    url: "/doc/workbench-living-terrain",
    theme: "deep-ink",
    run: async (page) => {
      await page.waitForSelector(".block--figure .img img");
      await scrollTo(page, ".block--pullquote", 380);
    },
  },
  {
    name: "25-settings",
    vp: desktop,
    url: "/settings",
  },
];

(async () => {
  const browser = await playwright.chromium.launch();
  const results = {};
  for (const s of SHOTS) {
    if (ONLY.length && !ONLY.some((o) => s.name.includes(o))) continue;
    const ctx = await browser.newContext({ viewport: { width: s.vp.width, height: s.vp.height }, deviceScaleFactor: SCALE, isMobile: !!s.vp.isMobile, hasTouch: !!s.vp.hasTouch, reducedMotion: "reduce" });
    await ctx.addInitScript((theme) => {
      localStorage.setItem("survey-studio:prefs:v1", JSON.stringify({ theme: theme || "limestone", focusDim: true, lineNumbers: false, sidebar: true, textSize: 0 }));
    }, s.theme ?? null);
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    page.on("request", (r) => {
      const u = new URL(r.url());
      if (!["localhost", "127.0.0.1"].includes(u.hostname) && !u.protocol.startsWith("data") && u.protocol !== "about:") errors.push("EXTERNAL REQUEST: " + r.url());
    });
    await page.goto(BASE + s.url, { waitUntil: "networkidle" });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(500);
    if (s.run) await s.run(page);
    await page.screenshot({ path: path.join(OUT, `${s.name}.png`) });
    let violations = [];
    if (s.axe !== false) {
      await page.addScriptTag({ path: AXE });
      const r = await page.evaluate(async () => {
        // eslint-disable-next-line no-undef
        const res = await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] }, iframes: true });
        return res.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 6).map((n) => ({ target: n.target.join(" "), summary: n.failureSummary?.split("\n").slice(0, 3).join(" ") })) }));
      });
      violations = r;
    }
    results[s.name] = { errors, violations };
    console.log(`${s.name}: ${violations.length ? violations.map((v) => `${v.id}(${v.nodes.length})`).join(", ") : "axe clean"}${errors.length ? " | ERRORS: " + errors.join(" ; ") : ""}`);
    await ctx.close();
  }
  fs.writeFileSync(path.join(OUT, "axe-results.json"), JSON.stringify(results, null, 2));
  await browser.close();
})();
