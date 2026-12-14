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

// SEC-01: inline raw HTML is sanitized together with the rendered Markdown around it. The old
// implementation used fixed `\u0001N\u0002` placeholders, which an entity-encoded control
// character in an attribute could forge (`alt="&#1;0&#2;"`). The marker is now random per call,
// substituted only in text positions, and C0 controls are stripped from every decoded value.
describe("SEC-01: forged placeholders and control characters", () => {
  const CONTROLS: string[] = [];
  for (let c = 0; c <= 0x1f; c++) CONTROLS.push(`&#${c};`, `&#x${c.toString(16)};`, `&#x${c.toString(16).toUpperCase()}`);
  CONTROLS.push("&#127;", "&#x7f;", "\u0001", "\u0002", "\u0000", "\u007f");
  const forged = (a: string, b: string, n = 0) => `${a}${n}${b}`;
  const MARKDOWN = 'Hello \\" onerror=alert(1) x=\\" *em* `c` [l](/x) ';

  /** Every attribute and text position of an allowed element, with the given payload in it. */
  const positions = (p: string) => [
    `<img src="/nope.png" alt="${p}">`,
    `<img src="/nope.png" title='${p}' alt=x>`,
    `<a href="/a${p}" title="${p}">t${p}</a>`,
    `<abbr title=${p.replace(/[\s"'>]/g, "")}>x</abbr>`,
    `<span lang="${p}" dir="${p}">${p}</span>`,
    `<kbd>${p}</kbd>`,
    `<time datetime="${p}">${p}</time>`,
    `<q cite="/c${p}">${p}</q>`,
    `${p}<b>${p}</b>${p}`,
  ];

  it("no rendered output has an event handler, a control character or a leftover marker", async () => {
    const docs: string[] = [];
    for (const a of CONTROLS) for (const b of ["&#2;", "&#1;", a]) for (const n of [0, 1, 2]) for (const pos of positions(forged(a, b, n))) docs.push(MARKDOWN + pos);
    const failures: string[] = [];
    for (let k = 0; k < docs.length; k += 400) {
      const htmls = await Promise.all(docs.slice(k, k + 400).map(async (s) => (await renderMarkdown(s)).html));
      for (const [i, h] of htmls.entries()) {
        if (/[\x00-\x08\x0B\x0E-\x1F\x7F]/.test(h)) failures.push(`control character in output of ${JSON.stringify(docs[k + i])}`);
        if (/ssm[0-9a-f]{32}z/.test(h)) failures.push(`marker leaked for ${JSON.stringify(docs[k + i])}`);
      }
      const problems = await check(htmls.map((h) => `<section>${h}</section>`).join(""));
      failures.push(...problems.map((p) => `${p} in batch ${k}`));
    }
    expect(failures.slice(0, 10)).toEqual([]);
    expect(dialogs).toBe(0);
  }, 120_000);

  it("the review's PoC renders no onerror attribute", async () => {
    const { html } = await renderMarkdown('Hello \\" onerror=alert(1) x=\\" <img src="/nope.png" alt="&#1;0&#2;">');
    expect(html).not.toMatch(/<img[^>]*\sonerror=/i);
    expect(await check(html)).toEqual([]);
  });

  it("a slot marker in an attribute is never substituted, and controls are stripped", () => {
    const marker = "ssm" + "0".repeat(32) + "z";
    const r = sanitizeHtml(`<span title="&#1;0&#2;${marker}0${marker}">${marker}0${marker}</span>`, { slots: { marker, pieces: ["<b>ok</b>"] } });
    expect(r.html).not.toMatch(/\u0001|\u0002/);
    expect(r.html).toBe(`<span title="0${marker}0${marker}"><b>ok</b></span>`);
    expect(r.slotUses).toEqual([1]);
  });

  it("a piece used twice makes the renderer fall back to escaped text", async () => {
    // Only reachable if the marker were known; simulate by checking the guard directly.
    const marker = "ssm" + "1".repeat(32) + "z";
    const r = sanitizeHtml(`${marker}0${marker}<i>${marker}0${marker}</i>`, { slots: { marker, pieces: ["<b>x</b>"] } });
    expect(r.slotUses).toEqual([2]);
  });
});

// SEC-03: pages are sanitized too, with a profile that allows only the colophon's swatches.
describe("SEC-03: the pages profile", () => {
  it("keeps the colophon swatch markup byte for byte", async () => {
    const md = '| <span class="swatch" style="background:#F1EFE6"></span> | Limestone |\n|---|---|\n';
    const { html, diagnostics } = await renderMarkdown(md, { htmlProfile: "pages" });
    expect(html).toContain('<span class="swatch" style="background:#F1EFE6"></span>');
    expect(diagnostics).toEqual([]);
  });
  it("removes everything else, including near-miss swatch values", async () => {
    for (const [h, gone] of [
      ["<script>alert(1)</script>", "<script"],
      ['<img src=x onerror="alert(1)">', "onerror"],
      ['<span class="swatch" style="background:url(/x)"></span>', "style="],
      ['<span class="swatch" style="background:#fff; position:fixed"></span>', "style="],
      ['<span class="swatch other" style="background:#fff"></span>', "class="],
      ['<div class="swatch" style="background:#fff"></div>', "style="],
      ['<a href="javascript:alert(1)">x</a>', "javascript:"],
    ] as const) {
      const { html, diagnostics } = await renderMarkdown(h, { htmlProfile: "pages" });
      expect(html, h).not.toContain(gone);
      expect(diagnostics.some((d) => d.level === "error" && /HTML removed from the published page/.test(d.message)), h).toBe(true);
    }
  });
  it("the default profile does not allow swatches", () => {
    expect(sanitizeHtml('<span class="swatch" style="background:#fff"></span>').html).toBe("<span></span>");
  });
});

// SEC-02: every directive attribute that reaches HTML is checked against its spec before render,
// and anything rendered is escaped. A hostile value in every attribute of every component.
describe("SEC-02: hostile values in every component attribute", () => {
  const HOSTILE = ['"><img src=x onerror=alert(1)>', "' onmouseover='alert(1)", '" onmouseover="alert(1)', "x\"><script>alert(1)</script>"];
  const BODY = "![a](/x.png) ![b](/y.png)\n\n| a | b |\n|---|---|\n| x | 1 |";

  it("renders no handler or script, and reports invalid values as errors", async () => {
    const { COMPONENTS, validate } = await import("../src/index.ts");
    const failures: string[] = [];
    const htmls: string[] = [];
    for (const spec of COMPONENTS) {
      for (const name of Object.keys(spec.attrs)) {
        for (const v of HOSTILE) {
          const q = v.includes("'") ? `"${v.replace(/"/g, '\\"')}"` : `'${v}'`;
          const head = `${spec.name}[t]{${name}=${q}}`;
          const src = spec.kind === "container" ? `:::${head}\n${BODY}\n:::` : `::${head}`;
          const { html } = await renderMarkdown(src);
          if (/<script|<[^>]*\son(?:error|mouseover)=/i.test(html)) failures.push(`${spec.name}.${name}: ${html.slice(0, 200)}`);
          htmls.push(html);
          const a = spec.attrs[name];
          if ((a.values || a.pattern) && !validate(src).some((d) => d.level === "error")) failures.push(`${spec.name}.${name} not reported`);
        }
      }
    }
    expect(failures).toEqual([]);
    for (let k = 0; k < htmls.length; k += 100) expect(await check(htmls.slice(k, k + 100).map((h) => `<section>${h}</section>`).join(""))).toEqual([]);
    expect(dialogs).toBe(0);
  }, 60_000);
});
