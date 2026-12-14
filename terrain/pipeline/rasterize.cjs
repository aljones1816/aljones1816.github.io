// Rasterise SVG/HTML files to PNG with Playwright's Chromium (already installed; do not run
// `playwright install`).
//   node rasterize.cjs <width> <height> <in.svg> <out.png> [<in.svg> <out.png> ...]
//   node rasterize.cjs --page <width> <in.html> <out.png>      (full-page screenshot)
const path = require("path");
const { chromium } = require("playwright");

(async () => {
  const args = process.argv.slice(2);
  const browser = await chromium.launch();
  if (args[0] === "--page") {
    const [, w, inp, out] = args;
    const page = await browser.newPage({ viewport: { width: +w, height: 900 } });
    await page.goto("file://" + path.resolve(inp));
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: out, fullPage: true });
  } else {
    const [w, h, ...pairs] = args;
    const page = await browser.newPage({ viewport: { width: +w, height: +h }, deviceScaleFactor: 1 });
    for (let i = 0; i < pairs.length; i += 2) {
      const svg = path.resolve(pairs[i]);
      await page.goto("file://" + svg);
      await page.waitForLoadState("networkidle");
      await page.screenshot({ path: pairs[i + 1] });
    }
  }
  await browser.close();
})();
