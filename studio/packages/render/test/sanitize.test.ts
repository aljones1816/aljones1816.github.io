/**
 * Safety of the escaping-by-construction renderer + allowlist sanitizer.
 *
 * Every output is loaded into a real browser (Playwright Chromium, already installed in this
 * environment; no browser download, no jsdom dependency) and the *parsed DOM* is checked against
 * the policy. Checking the browser's DOM rather than the HTML string catches parser-differential
 * (mXSS) tricks. Any alert/confirm/prompt dialog fails the test, too.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { renderMarkdown, sanitizeHtml } from "../src/index.ts";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any, page: any;
let dialogs = 0;

beforeAll(async () => {
  const pw = require(require.resolve("playwright", { paths: ["/opt/node-tools/node_modules", process.cwd()] }));
  browser = await pw.chromium.launch();
  page = await browser.newPage();
  page.on("dialog", async (d: { dismiss: () => Promise<void> }) => {
    dialogs++;
    await d.dismiss();
  });
});
afterAll(async () => browser?.close());

const VECTORS = [
  "<script>alert(1)</script>",
  "<SCRIPT SRC=//evil/x.js></SCRIPT>",
  "<img src=x onerror=alert(1)>",
  "<img src=x onerror=\"alert(1)\"//",
  '<img src="javascript:alert(1)">',
  "<svg onload=alert(1)>",
  "<svg><script>alert(1)</script></svg>",
  "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
  "<iframe src=javascript:alert(1)></iframe>",
  "<iframe srcdoc=\"<script>alert(1)</script>\"></iframe>",
  '<a href="javascript:alert(1)">x</a>',
  '<a href="JaVaScRiPt:alert(1)">x</a>',
  '<a href="jav&#x09;ascript:alert(1)">x</a>',
  '<a href="&#106;avascript:alert(1)">x</a>',
  '<a href=" javascript:alert(1)">x</a>',
  '<a href="vbscript:msgbox(1)">x</a>',
  '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>',
  '<a href="x" onclick="alert(1)" onmouseover=alert(1)>x</a>',
  '<div style="background:url(javascript:alert(1))">x</div>',
  "<style>body{background:red}</style>",
  "<link rel=stylesheet href=//evil/x.css>",
  '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">',
  "<base href=//evil/>",
  "<object data=javascript:alert(1)></object>",
  "<embed src=javascript:alert(1)>",
  "<form action=javascript:alert(1)><button>x</button></form>",
  "<button formaction=javascript:alert(1)>x</button>",
  "<input autofocus onfocus=alert(1)>",
  "<details open ontoggle=alert(1)>x</details>",
  "<body onload=alert(1)>",
  "<scr<script>ipt>alert(1)</scr</script>ipt>",
  "<<script>script>alert(1)<</script>/script>",
  "<!--><script>alert(1)</script>-->",
  "<!-- --!><script>alert(1)</script> -->",
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
  '<p title="</p><script>alert(1)</script>">x</p>',
  "<textarea><script>alert(1)</script></textarea>",
  "<template><script>alert(1)</script></template>",
  "<a href='http://ok' title='\" onmouseover=alert(1) x=\"'>y</a>",
  "<img src=\"x\" alt=\"`onerror=alert(1)\">",
  "<x onclick=alert(1)>custom</x>",
  "<video><source onerror=alert(1)></video>",
  "<audio src=x onerror=alert(1)>",
  "<marquee onstart=alert(1)>",
  "<isindex action=javascript:alert(1) type=image>",
  "<table background=javascript:alert(1)>",
  "<div id=x tabindex=1 onfocusin=alert(1)>x</div>",
  // Markdown-level vectors
  "[x](javascript:alert(1))",
  "[x](JAVASCRIPT:alert(1))",
  "[x](<javascript:alert(1)>)",
  "[x](java\\script:alert(1))",
  "[x]( javascript:alert(1) )",
  "[x](&#106;avascript:alert(1))",
  "![x](javascript:alert(1))",
  "![x\" onerror=\"alert(1)](/a.jpg)",
  "[x](/a \"t\\\" onmouseover=\\\"alert(1)\")",
  "<javascript:alert(1)>",
  "[ref]\n\n[ref]: javascript:alert(1)",
  ":::figure{credit=\"\\\" onload=alert(1) x=\\\"\"}\n![a](/a.jpg)\n:::",
  ":::fieldnote[<img src=x onerror=alert(1)>]{date=\"2026-01-01\\\" onclick=alert(1)\"}\nx\n:::",
  ":::chart[t]{type=bar unit=\"<script>alert(1)</script>\"}\n| a | b |\n|---|---|\n| <img src=x onerror=alert(1)> | 1 |\n:::",
  "::terrain[<script>alert(1)</script>]{study=\"x\\\"><script>alert(1)</script>\"}",
  "::project{id=\"x\\\" onmouseover=\\\"alert(1)\"}",
  "```js\" onmouseover=\"alert(1)\n</code></pre><script>alert(1)</script>\n```",
  "`</code><script>alert(1)</script>`",
  "$$\\href{javascript:alert(1)}{x}$$",
  "$$\n\\url{javascript:alert(1)}\n$$",
  "Inline <kbd onclick=alert(1)>K</kbd> and <abbr title=x onmouseover=alert(1)>A</abbr>",
  "<div>\n\n[x](javascript:alert(1))\n\n</div>",
];

const ALLOWED_URL = /^(?:https?:|mailto:|tel:|[^a-z]|[a-z][^:]*(?:[/?#]|$))/i;

async function check(html: string) {
  await page.setContent(`<!doctype html><body><div id=root>${html}</div></body>`, { waitUntil: "load" });
  await page.waitForTimeout(20);
  return page.evaluate(() => {
    const problems: string[] = [];
    const FORBIDDEN = new Set(["SCRIPT", "IFRAME", "OBJECT", "EMBED", "STYLE", "LINK", "META", "BASE", "FORM", "BUTTON", "TEXTAREA", "SELECT", "FRAME", "FRAMESET", "VIDEO", "AUDIO", "SOURCE", "MARQUEE", "TEMPLATE", "NOSCRIPT"]);
    const root = document.getElementById("root")!;
    for (const el of Array.from(root.querySelectorAll("*"))) {
      const tag = el.tagName.toUpperCase();
      const inKatex = !!el.closest(".katex");
      const inChart = !!el.closest("svg.chart__svg");
      if (FORBIDDEN.has(tag)) problems.push(`forbidden <${tag}>`);
      if (tag === "INPUT" && !(el.getAttribute("type") === "checkbox" && el.hasAttribute("disabled"))) problems.push("input");
      if ((tag === "SVG" && !el.classList.contains("chart__svg")) || (el.namespaceURI === "http://www.w3.org/2000/svg" && !inChart)) problems.push("svg outside charts");
      if (el.namespaceURI === "http://www.w3.org/1998/Math/MathML" && !inKatex) problems.push("math outside katex");
      for (const a of Array.from(el.attributes)) {
        const n = a.name.toLowerCase();
        if (n.startsWith("on")) problems.push(`event handler ${n} on <${tag}>`);
        if (n === "style" && !inKatex) problems.push(`style on <${tag}>`);
        if (["href", "src", "action", "formaction", "xlink:href", "background", "data", "srcdoc", "poster", "cite"].includes(n)) {
          const v = a.value.replace(/[\u0000- ]/g, "");
          if (!/^(?:https?:|mailto:|tel:)/i.test(v) && /^[a-z][a-z0-9+.-]*:/i.test(v)) problems.push(`unsafe ${n}=${a.value}`);
          if (n === "srcdoc") problems.push("srcdoc");
        }
      }
    }
    return problems;
  });
}

describe("XSS vectors through the full renderer (site dialect)", () => {
  it.each(VECTORS)("%s", async (md) => {
    dialogs = 0;
    const { html } = await renderMarkdown(md);
    const problems = await check(html);
    expect(problems, html).toEqual([]);
    expect(dialogs).toBe(0);
  });
});

describe("XSS vectors through the raw sanitizer alone", () => {
  it.each(VECTORS.filter((v) => v.startsWith("<")))("%s", async (h) => {
    const problems = await check(sanitizeHtml(h).html);
    expect(problems).toEqual([]);
  });
});

describe("generated fuzz corpus", () => {
  it("500 random tag soups produce no policy violations", async () => {
    const parts = ["<", ">", "</", "/>", "a", "img", "script", "svg", "iframe", "div", "p", " ", "=", '"', "'", "`", "onerror", "onclick", "href", "src", "javascript:", "alert(1)", "&#106;", "&lt;", "<!--", "-->", "x", "style", "<![CDATA[", "]]>", "\n", "[", "](", ")", ":::", "::", "{", "}", "*", "_", "$$", "\\"];
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const failures: string[] = [];
    const batch: string[] = [];
    for (let i = 0; i < 500; i++) {
      let s = "";
      const n = 5 + Math.floor(rnd() * 40);
      for (let j = 0; j < n; j++) s += parts[Math.floor(rnd() * parts.length)];
      batch.push(s);
    }
    // render all into one page per 50 to keep it fast
    for (let k = 0; k < batch.length; k += 50) {
      const htmls = await Promise.all(batch.slice(k, k + 50).map(async (s) => (await renderMarkdown(s)).html));
      const problems = await check(htmls.map((h) => `<section>${h}</section>`).join(""));
      if (problems.length) failures.push(...problems.map((p) => `${p} in batch ${k}`));
    }
    expect(failures).toEqual([]);
    expect(dialogs).toBe(0);
    void ALLOWED_URL;
  });
});
