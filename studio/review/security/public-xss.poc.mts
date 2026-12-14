/**
 * PoC: stored XSS on the PUBLIC site (alanjones.dev) from a document published by the studio.
 *
 *   cd studio && node --experimental-strip-types review/security/public-xss.poc.mts
 *
 * Renders each payload through the exact Markdown processor the public site's astro.config.mjs uses
 * (`studioMarkdown({ trustedCollections: ["pages"] })`, collection taken from the file path as in a
 * real build), runs the studio's own publish gate (`publishChecks`, what disables the Publish
 * button), then loads the HTML in Chromium with no CSP (the public site sends none) and reports
 * whether script ran. Exit code 1 if any payload executes.
 *
 * Findings (studio/docs/REVIEW_SECURITY.md):
 *   SEC-01  sanitizer placeholder smuggling (`&#1;N&#2;` in an allowed attribute) → attribute breakout,
 *           any collection, passes the publish gate with zero errors and zero warnings.
 *   SEC-02  component `layout` attribute is interpolated unescaped (blocked by the client gate only;
 *           the Worker publishes it if the gate is bypassed).
 *   SEC-03  `pages` documents are rendered with raw HTML trusted on the site, but the studio's
 *           publish gate only says "Raw HTML not rendered" (a warning).
 */
import { createRequire } from "node:module";
import { studioMarkdown } from "../../packages/render/src/astro.ts";
import { publishChecks } from "../../app/src/api/plan.ts";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const fm = (title: string) => `---\ntitle: "${title}"\ndescription: "PoC"\ndate: 2026-12-14\n---\n\n`;

const payloads: { id: string; collection: "notes" | "pages"; body: string }[] = [
  // SEC-01: the inline-HTML sanitizer swaps placeholders \u0001N\u0002 for rendered Markdown AFTER
  // sanitizing; an attribute value decoded from &#1;0&#2; becomes placeholder 0, i.e. the rendered
  // text node before it, whose `"` breaks out of the attribute. Fires on load (img onerror).
  { id: "SEC-01 placeholder smuggling (notes)", collection: "notes", body: `Hello \\" onerror=document.title=/PWNED/.source x=\\" <img src="/nope.png" alt="&#1;0&#2;"> world\n` },
  // SEC-02: unescaped `layout` value in a component's class attribute.
  { id: "SEC-02 layout attribute injection (notes)", collection: "notes", body: `:::figure{layout='"><img src=/nope.png onerror=document.title=/PWNED/.source>'}\n![a](/x.png)\n:::\n` },
  // SEC-03: raw HTML in a `pages` document is emitted verbatim on the site.
  { id: "SEC-03 pages raw HTML (pages)", collection: "pages", body: `<img src="/nope.png" onerror="document.title='PWNED'">\n` },
];

// After the fixes: the site's processor (astro.config.mjs) sanitizes every collection and fails the
// build on renderer errors. `failOnError: false` (as in `astro dev`) shows what would be rendered
// anyway; `build` reports whether `astro build` would refuse the document.
const renderer = await studioMarkdown({ failOnError: false }).createRenderer({ syntaxHighlight: false });
const strict = await studioMarkdown({ failOnError: true }).createRenderer({ syntaxHighlight: false });
const browser = await chromium.launch();
let executed = 0;
try {
  for (const p of payloads) {
    const source = fm(p.id) + p.body;
    const fileURL = new URL(`file:///site/src/content/${p.collection}/poc.md`);
    const { code } = await renderer.render(p.body, { fileURL });
    const build = await strict.render(p.body, { fileURL }).then(() => "accepted", (e: Error) => `FAILS (${e.message.split("\n")[1]?.trim().slice(0, 120)})`);
    const checks = publishChecks({ id: "doc_poc", collection: p.collection, slug: "poc", source, publishedSource: null }, [], {});
    const errors = checks.filter((c) => c.level === "error").map((c) => c.message);
    const warnings = checks.filter((c) => c.level === "warning").map((c) => c.message);
    const page = await browser.newPage();
    await page.route("**/*", (r: { fulfill: (o: object) => unknown }) => r.fulfill({ status: 404, body: "" }));
    await page.setContent(`<!doctype html><title>clean</title><body>${code}</body>`);
    await page.waitForTimeout(300);
    const pwned = (await page.title()) === "PWNED";
    if (pwned) executed++;
    console.log(`\n=== ${p.id}`);
    console.log("site HTML:   ", code.trim().split("\n")[0].slice(0, 220));
    console.log("publish gate:", errors.length ? `BLOCKED (${errors.length} error): ${errors[0]}` : `allows publish (${warnings.length} warning${warnings.length === 1 ? "" : "s"}${warnings.length ? ": " + warnings.join(" | ") : ""})`);
    console.log("astro build: ", build);
    console.log("script ran:  ", pwned ? "YES — JavaScript executed on the public page" : "no");
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(`\n${executed}/${payloads.length} payloads executed script.`);
process.exit(executed ? 1 : 0);
