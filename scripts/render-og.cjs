// Renders scripts/og-image.html to public/og.png and the monogram to public/apple-touch-icon.png.
// Needs Playwright with a Chromium build available (not a project dependency):
//   npx -y playwright@latest install chromium && node scripts/render-og.cjs
const path = require("node:path");
const { chromium } = require("playwright");

(async () => {
  const root = path.resolve(__dirname, "..");
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.goto("file://" + path.join(root, "scripts/og-image.html"));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(root, "public/og.png") });

  const icon = await browser.newPage({ viewport: { width: 180, height: 180 }, deviceScaleFactor: 1 });
  await icon.setContent(
    `<style>html,body{margin:0;background:#F1EFE6}</style><img src="file://${path.join(root, "public/favicon.svg")}" width="180" height="180">`
  );
  await icon.waitForTimeout(100);
  await icon.screenshot({ path: path.join(root, "public/apple-touch-icon.png") });
  await browser.close();
})();
