import GithubSlugger from "github-slugger";
import { describe, expect, it } from "vitest";
import { renderMarkdown, Slugger, splitFrontmatter, parseFrontmatter, setFrontmatterField, validate } from "../src/index.ts";
import fs from "node:fs";
import path from "node:path";
import { CORPUS, corpusFiles } from "./helpers.ts";

describe("site dialect HTML", () => {
  it("renders GFM like Astro's Sätteri (footnotes, tables, tasks, strikethrough)", async () => {
    const { html } = await renderMarkdown("A[^1] ~~b~~\n\n- [x] done\n- [ ] todo\n\n| a | b |\n|:-|-:|\n| 1 | 2 |\n\n[^1]: Note.\n");
    expect(html).toContain('<sup><a href="#user-content-fn-1" id="user-content-fnref-1" data-footnote-ref aria-describedby="footnote-label">1</a></sup>');
    expect(html).toContain("<del>b</del>");
    expect(html).toContain('<ul class="contains-task-list">');
    expect(html).toContain('<li class="task-list-item"><input type="checkbox" checked disabled> done</li>');
    expect(html).toContain('<th align="left">a</th>');
    expect(html).toContain('<section data-footnotes class="footnotes"><h2 class="sr-only" id="footnote-label">Footnotes</h2>');
  });
  it("applies smart punctuation by default and not inside code", async () => {
    const { html } = await renderMarkdown("\"It's\" -- here... `\"raw\"`\n");
    expect(html).toBe("<p>“It’s” – here… <code>\"raw\"</code></p>\n");
  });
  it("keeps prose colons and dollars literal", async () => {
    const { html } = await renderMarkdown("At 12:30 note:important costs $5 and $10.\n");
    expect(html).toBe("<p>At 12:30 note:important costs $5 and $10.</p>\n");
  });
  it("handles draft placeholders like src/lib/drafts.mjs", async () => {
    const md = "[Draft: x]\n\nKeep\n\n## [Draft heading]\n";
    expect((await renderMarkdown(md, { drafts: { show: true } })).html).toContain('<p class="draft">[Draft: x]</p>');
    const hidden = await renderMarkdown(md, { drafts: { show: false } });
    expect(hidden.html).not.toContain("Draft");
    expect(hidden.headings).toEqual([]);
  });
  it("produces heading ids identical to github-slugger", () => {
    const samples = ["Hello World", "Hello World", "What's new?", "Ünïcödé — dashes – and ‘quotes’", "C++ & Rust: 2026", "  spaced  out  ", "emoji 🎉 here", "日本語の見出し", "under_score-and-hyphen", "Ελληνικά", ""];
    const ours = new Slugger();
    const theirs = new GithubSlugger();
    for (const s of samples) expect(ours.slug(s)).toBe(theirs.slug(s));
  });
});

describe("components", () => {
  const source = fs.readFileSync(path.join(CORPUS, "directives.md"), "utf8");
  it("the component sheet validates without errors", () => {
    const errors = validate(source).filter((d) => d.level === "error");
    expect(errors).toEqual([]);
  });
  it("renders every component with its class and accessible semantics", async () => {
    const { html, diagnostics } = await renderMarkdown(splitFrontmatter(source).body);
    expect(diagnostics.filter((d) => d.level === "error")).toEqual([]);
    for (const cls of ['class="figure"', "figure--wide", "figure--full", 'class="compare', 'class="gallery', 'class="inset inset--right', 'class="pullquote" aria-hidden="true"', 'class="fieldnote fieldnote--update" aria-label="Update"', 'class="code-figure"', 'class="math math-inline"', 'class="math math-display"', 'class="chart chart--column', 'role="img"', '<details class="chart__data">', 'class="terrain-embed', 'class="ref-card ref-card--project"', 'class="ref-card ref-card--article"']) {
      expect(html).toContain(cls);
    }
    expect(html).toContain("<math"); // KaTeX MathML for screen readers
  });
  it.each([
    [":::figure\nNo image here.\n:::\n", "figure needs exactly one image"],
    [":::compare\n![a](/a.jpg)\n:::\n", "compare needs exactly two images"],
    [":::gallery\n![a](/a.jpg)\n:::\n", "gallery needs at least two images"],
    [":::inset\nNo image.\n:::\n", "inset must start with a paragraph containing exactly one image"],
    [":::pullquote\n- a list\n:::\n", "pullquote may only contain paragraphs"],
    [":::chart[T]{type=pie}\n| a | b |\n|---|---|\n| x | 1 |\n:::\n", '"type" must be one of'],
    [":::chart[T]{type=bar}\n| a | b |\n|---|---|\n| x | nope |\n:::\n", "is not a number"],
    [":::chart{type=bar}\n| a | b |\n|---|---|\n| x | 1 |\n:::\n", "needs a [label]"],
    ["::terrain{study=nowhere-01}\n", 'unknown terrain study "nowhere-01"'],
    ["::project\n", 'missing required attribute "id"'],
    [":::figure{layout=huge}\n![a](/a.jpg)\n:::\n", '"layout" must be one of'],
    [":::figure\n![a](/a.jpg)\n", "never closed"],
    ["::figure{layout=wide}\n", "must be a container"],
    [":::widget\nx\n:::\n", 'Unsupported block "widget"'],
  ])("validation: %j", (md, message) => {
    const diags = validate(md, { terrain: (s) => (s === "mount-desert-island-01" ? { title: "MDI", alt: "x", src: "/x.svg" } : undefined) });
    expect(diags.map((d) => d.message).join("\n")).toContain(message);
  });
  it("unknown directives render their content in a marked wrapper (never dropped)", async () => {
    const r = await renderMarkdown(":::widget{a=1}\nKeep **me**.\n:::\n\n::embed[label]{x=1}\n");
    expect(r.html).toContain('<div class="directive-unsupported" data-directive="widget">\n<p>Keep <strong>me</strong>.</p>\n</div>');
    expect(r.html).toContain('<p class="directive-unsupported" data-directive="embed">label</p>');
    expect(r.diagnostics.some((d) => d.level === "error")).toBe(true);
  });
  it("charts are static SVG with no script and escaped labels", async () => {
    const r = await renderMarkdown(':::chart[Tom & \"Jerry\" 1 < 2]{type=line}\n| k | v |\n|---|---|\n| <script>alert(1)</script> | 1 |\n| b | 3 |\n:::\n');
    expect(r.html).not.toMatch(/<script/);
    expect(r.html).toContain('<title id="chart-1-t">Tom &amp; “Jerry” 1 &lt; 2</title>');
    expect(r.html).toContain("<svg");
  });
});

describe("frontmatter subset", () => {
  it("parses every note's frontmatter", () => {
    for (const { name, source } of corpusFiles()) {
      const fm = splitFrontmatter(source);
      expect(fm.raw, name).not.toBeNull();
      const { data, errors } = parseFrontmatter(fm.raw!);
      expect(errors, name).toEqual([]);
      expect(typeof data.title).toBe("string");
      expect(Array.isArray(data.tags)).toBe(true);
    }
  });
  it("rewrites one key and leaves the rest byte-identical", () => {
    const raw = 'title: "A"\n# comment\ntags: ["x"]\ndraft: true';
    expect(setFrontmatterField(raw, "draft", false)).toBe('title: "A"\n# comment\ntags: ["x"]\ndraft: false');
    expect(setFrontmatterField(raw, "updated", "2027-01-02")).toBe(raw + "\nupdated: 2027-01-02");
  });
  it("reports unsupported YAML instead of guessing", () => {
    expect(parseFrontmatter("a: &anchor x").errors.length).toBe(1);
    expect(parseFrontmatter("a: {b: 1}").errors.length).toBe(1);
  });
});
