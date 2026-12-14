import { describe, expect, it } from "vitest";
import { blockSources, createPreserver, normalize, parseBlocks, renderMarkdown, serialize, splitFrontmatter } from "../src/index.ts";
import { corpusFiles, repoMarkdown } from "./helpers.ts";

describe("document round trips", () => {
  for (const { name, source } of [...corpusFiles(), ...repoMarkdown()]) {
    it(`${name}: canonical form is idempotent and renders identically`, async () => {
      const n1 = normalize(source);
      expect(normalize(n1)).toBe(n1);
      const a = await renderMarkdown(splitFrontmatter(source).body);
      const b = await renderMarkdown(splitFrontmatter(n1).body);
      expect(b.html).toBe(a.html);
    });
    it(`${name}: with block preservation the output is byte-identical`, () => {
      const body = splitFrontmatter(source).body;
      const p = parseBlocks(body);
      const srcs = blockSources(body, p.tree);
      const out = /^\n*/.exec(body)![0] + serialize(p.tree, { preserve: createPreserver(p, (_n, i) => srcs[i]) });
      expect(out).toBe(body);
    });
  }
  for (const { name, source } of repoMarkdown()) {
    if (!name.startsWith("notes/")) continue;
    it(`${name}: canonical form equals the file as written`, () => expect(normalize(source)).toBe(source));
  }
});

describe("known canonical normalizations (documented in FORMAT.md §10)", () => {
  const cases: Array<[string, string]> = [
    ["Unneeded escape \\# mid-line\n", "Unneeded escape # mid-line\n"],
    ["| a   | b |\n|---|---|\n| 1   | 2 |\n", "| a | b |\n|---|---|\n| 1 | 2 |\n"],
    ["1. one\n1. two\n", "1. one\n2. two\n"],
    ["a ~one~ b\n", "a ~~one~~ b\n"],
    ["::x{a='q'}\n", "::x{a=q}\n"],
    ["Line one   \nline two\n", "Line one  \nline two\n"],
    ["text\n\n\n\nmore\n", "text\n\nmore\n"],
  ];
  it.each(cases)("%j → %j", (input, out) => expect(normalize(input)).toBe(out));
});

describe("style preservation", () => {
  const same = [
    "* star\n* bullets\n",
    "1) paren\n2) list\n",
    "Setext\n======\n",
    "~~~js\ncode\n~~~\n",
    "````\n```\n````\n",
    "    indented code\n",
    "a  \nhard (spaces)\n",
    "a\\\nhard (backslash)\n",
    "***\n",
    "_under_ and __strong__\n",
    "[a](</url with spaces>) [b](/u 'single') [c](/u (paren))\n",
    "&copy; &mdash;\n",
    ":::figure{layout=wide credit=\"Alan Jones\"}\n![x](/y.jpg)\n:::\n",
    "::::fieldnote\n:::pullquote\nq\n:::\n::::\n",
    "Price $5 and $10, 12:30, note:important, snake_case.\n",
  ];
  it.each(same)("%j is already canonical", (md) => expect(normalize(md)).toBe(md));
});
