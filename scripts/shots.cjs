#!/usr/bin/env node
// Project screenshots (public/shots/, listed in src/data/shots.ts): pictures of the projects
// themselves, taken from the live products (Around Here, Sojourness, simpleTemp).
//
//   node scripts/shots.cjs            capture from the live sites, then write the WebP files
//   node scripts/shots.cjs --from DIR write the WebP files from PNG captures already in DIR
//   node scripts/shots.cjs --only sojourness   one project's pictures
//                                              (around-here | sojourness | simpletemp)
//
// Needs Playwright with Chromium, and sharp (both come with the dev tooling; neither is a
// dependency of the site). Each capture is taken at two or three device pixels per CSS pixel and
// written at the widths the pages ask for. After a new capture, check the `alt` texts and
// captions that describe what is on screen (src/data/shots.ts, src/data/project-figures.ts).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const OUT = path.join(__dirname, "..", "public", "shots");
const AROUND_HERE = "https://aroundheremaine.com";
const SEARCH = "/events?q=things%20to%20do%20with%20an%20infant";
const SOJOURNESS = "https://www.sojourness.com";
const SOJOURNESS_TRIP = "/trips/cotswold-wander";
const SIMPLETEMP = "https://simpletemp.alanjones.dev";

/** name → the capture it is cut from, the crop in device pixels, and the widths to write. */
const SHOTS = {
  "around-here-home": { from: "home", crop: [0, 0, 2880, 1472], widths: [960, 1440, 2400] },
  "around-here-search": { from: "search", crop: [0, 0, 2880, 1640], widths: [960, 1440, 2400] },
  "around-here-day": { from: "day", crop: [0, 0, 2880, 1640], widths: [960, 1440, 2400] },
  "around-here-places": { from: "places", crop: [0, 0, 2880, 1640], widths: [960, 1440, 2400] },
  "around-here-map-far": { from: "map-far", widths: [412, 824] },
  "around-here-map-near": { from: "map-near", widths: [412, 824] },
  "around-here-organizers": { from: "organizers", crop: [0, 0, 1720, 1560], widths: [600, 860, 1720] },
  "around-here-mobile": { from: "mobile-home", widths: [390, 780, 1170] },
  "sojourness-home": { from: "sj-home", crop: [0, 0, 2880, 1230], widths: [960, 1440, 2400] },
  "sojourness-trip": { from: "sj-trip", crop: [0, 0, 2880, 1800], widths: [720, 1440, 2160] },
  "sojourness-itinerary": { from: "sj-itinerary", crop: [0, 0, 1040, 2000], widths: [390, 520, 1040] },
  "simpletemp-home": { from: "st-home", widths: [800, 1200, 2400] },
  "simpletemp-series": { from: "st-series", widths: [580, 1160, 2320] },
  "simpletemp-map": { from: "st-map", widths: [580, 1160, 2320] },
  "simpletemp-lesson": { from: "st-lesson", widths: [388, 776, 1552] },
  "simpletemp-mobile": { from: "st-mobile", widths: [390, 780, 1170] },
};

/** The project a picture belongs to: the start of its name. */
const PROJECTS = ["around-here", "sojourness", "simpletemp"];
const projectOf = (name) => PROJECTS.find((p) => name.startsWith(`${p}-`));

/** `--only around-here` (or another project) captures and writes that project's pictures alone. */
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
const wanted = (project) => !only || only === project;

async function capture(dir) {
  const { chromium } = require("playwright");
  const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY } : undefined;
  const browser = await chromium.launch({ proxy });
  const open = async (page, url) => {
    await page.goto(AROUND_HERE + url, { waitUntil: "networkidle", timeout: 60_000 });
    await page.waitForTimeout(3500); // map tiles
  };
  const shot = (target, name) => target.screenshot({ path: path.join(dir, `${name}.png`) });
  if (wanted("sojourness")) await captureSojourness(browser, dir);
  if (wanted("simpletemp")) await captureSimpleTemp(browser, dir);
  if (!wanted("around-here")) return browser.close();

  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await desktop.newPage();
  await open(page, "/");
  await shot(page, "home");
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  await open(page, `/day/${today}`);
  await shot(page, "day");
  await open(page, "/places");
  await shot(page, "places");
  // The search the write-up talks about, and its map: as found, then zoomed in on the largest
  // cluster of pins so that it comes apart.
  await open(page, SEARCH);
  await shot(page, "search");
  const map = page.locator(".map").first();
  await shot(map, "map-far");
  const clusters = await page.locator(".map button[aria-label*=' events at ']").all();
  let biggest = null;
  let most = 0;
  for (const c of clusters) {
    const n = parseInt((await c.getAttribute("aria-label")) ?? "", 10);
    if (n > most) [most, biggest] = [n, c];
  }
  if (biggest) {
    const box = await biggest.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, -260);
      await page.waitForTimeout(500);
    }
    await page.waitForTimeout(3500);
  }
  await shot(map, "map-near");
  await desktop.close();

  const narrow = await browser.newContext({ viewport: { width: 860, height: 900 }, deviceScaleFactor: 2 });
  const sources = await narrow.newPage();
  await open(sources, "/sources");
  await shot(sources, "organizers");
  await narrow.close();

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const mobile = await phone.newPage();
  await open(mobile, "/");
  await shot(mobile, "mobile-home");
  await browser.close();
}

/** Sojourness: the home page, one trip, and that trip's days. Cookies are declined first. */
async function captureSojourness(browser, dir) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const open = async (url) => {
    await page.goto(SOJOURNESS + url, { waitUntil: "networkidle", timeout: 60_000 });
    await page.waitForTimeout(1500);
    const decline = page.getByRole("button", { name: "Decline" });
    if (await decline.count()) await decline.first().click();
    await page.waitForTimeout(800);
  };
  await open("/");
  await page.screenshot({ path: path.join(dir, "sj-home.png") });
  await open(SOJOURNESS_TRIP);
  await page.screenshot({ path: path.join(dir, "sj-trip.png") });
  // The itinerary, at the width of a column: its heading, the first day open, the next ones
  // closed. Cut above the bar that narrow screens pin to the bottom of the window.
  await page.setViewportSize({ width: 520, height: 1120 });
  await page.waitForTimeout(800);
  await page.getByRole("heading", { name: "Your Journey, Day by Day" }).evaluate((h) => scrollTo(0, h.getBoundingClientRect().top + scrollY - 28));
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(dir, "sj-itinerary.png") });
  await ctx.close();
}

/**
 * simpleTemp: the top of the data page, its chart and its map, one of the worked examples under
 * "How it works", and the chart on a phone. The page is 1120px wide at most, so the window is
 * 1200px: little empty margin. Pictures of one part of the page keep some of the page around it.
 */
async function captureSimpleTemp(browser, dir) {
  const shot = (page, name, clip) => page.screenshot({ path: path.join(dir, `${name}.png`), clip });
  /** Scrolls `selector` (to `selectorEnd`, if given) into the window and returns the box around it, `pad` wider. */
  const around = async (page, selector, pad, selectorEnd = selector) => {
    await page.locator(selector).evaluate((el, pad) => scrollTo(0, el.getBoundingClientRect().top + scrollY - pad), pad);
    await page.waitForTimeout(1200);
    const a = await page.locator(selector).boundingBox();
    const b = await page.locator(selectorEnd).boundingBox();
    const x = Math.min(a.x, b.x);
    const right = Math.max(a.x + a.width, b.x + b.width);
    return { x: x - pad, y: a.y - pad, width: right - x + 2 * pad, height: b.y + b.height - a.y + 2 * pad };
  };
  const ready = async (ctx) => {
    await ctx.route(/cloudflareinsights/, (r) => r.abort()); // the page's analytics beacon
    const page = await ctx.newPage();
    await page.goto(SIMPLETEMP + "/", { waitUntil: "networkidle", timeout: 60_000 });
    await page.waitForTimeout(2000);
    return page;
  };

  const ctx = await browser.newContext({ viewport: { width: 1200, height: 1000 }, deviceScaleFactor: 2 });
  const page = await ready(ctx);
  // The heading, the three numbers and the sentence under them; cut above the chart's settings.
  await shot(page, "st-home", { x: 0, y: 0, width: 1200, height: 664 });
  await shot(page, "st-series", await around(page, "#figure-series", 20));
  await page.locator("#figure-map").scrollIntoViewIfNeeded();
  await page.locator("#figure-map svg path, #figure-map canvas").first().waitFor({ timeout: 30_000 });
  await shot(page, "st-map", await around(page, "#figure-map", 20));
  // How it works, the second example: eight stations in the hot south, as readings and then as
  // anomalies (its third step).
  await page.locator('a[data-view="explain"]').click();
  await page.waitForTimeout(1500);
  for (let i = 0; i < 2; i++) {
    await page.locator("#fig-sample .step-next").click();
    await page.waitForTimeout(1200);
  }
  await shot(page, "st-lesson", await around(page, "#idea-sample h3", 20, "#fig-sample"));
  await ctx.close();

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const mobile = await ready(phone);
  await mobile.locator("#figure-series").evaluate((el) => scrollTo(0, el.getBoundingClientRect().top + scrollY - 16));
  await mobile.waitForTimeout(1200);
  await mobile.screenshot({ path: path.join(dir, "st-mobile.png") });
  await phone.close();
}

async function write(dir) {
  const sharp = require("sharp");
  fs.mkdirSync(OUT, { recursive: true });
  for (const [name, { from, crop, widths }] of Object.entries(SHOTS)) {
    if (!wanted(projectOf(name))) continue;
    const src = path.join(dir, `${from}.png`);
    if (!fs.existsSync(src)) throw new Error(`no capture ${src}`);
    for (const w of widths) {
      let img = sharp(src);
      if (crop) img = img.extract({ left: crop[0], top: crop[1], width: crop[2], height: crop[3] });
      const info = await img.resize({ width: w }).webp({ quality: 84, effort: 6 }).toFile(path.join(OUT, `${name}-${w}.webp`));
      console.log(`${name}-${w}.webp  ${info.width}×${info.height}  ${(info.size / 1024).toFixed(0)} KB`);
    }
  }
}

(async () => {
  const i = process.argv.indexOf("--from");
  const dir = i > 0 ? process.argv[i + 1] : fs.mkdtempSync(path.join(os.tmpdir(), "shots-"));
  if (i < 0) await capture(dir);
  if (i < 0) console.log(`captures in ${dir}`);
  await write(dir);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
