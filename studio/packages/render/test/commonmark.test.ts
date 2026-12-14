import spec from "commonmark-spec";
import { describe, expect, it } from "vitest";
import { parseBlocks } from "../src/block.ts";
import { HtmlRenderer } from "../src/html.ts";
import { serialize } from "../src/serialize.ts";

const tests = spec.tests.map((t) => ({ ...t, markdown: t.markdown.replace(/→/g, "\t"), html: t.html.replace(/→/g, "\t") }));
const render = (md: string) => new HtmlRenderer({ dialect: "spec", rawHtml: "trusted" }).render(parseBlocks(md, { autolinkLiterals: false }).tree);
const norm = (h: string) => h.replace(/\n+/g, "\n").replace(/>\s*\n\s*</g, "><").trim();

describe("CommonMark 0.31.2 spec conformance", () => {
  it.each(tests.map((t) => [t.number, t.section, t]))("example %i (%s)", (_n, _s, t) => {
    expect(norm(render(t.markdown))).toBe(norm(t.html));
  });
});

describe("canonical serializer on the spec corpus", () => {
  it.each(tests.map((t) => [t.number, t]))("example %i: render(md) == render(serialize(md)), idempotent", (_n, t) => {
    const s1 = serialize(parseBlocks(t.markdown).tree);
    const s2 = serialize(parseBlocks(s1).tree);
    const html = (md: string) => new HtmlRenderer({ dialect: "spec", rawHtml: "trusted" }).render(parseBlocks(md).tree);
    expect(html(s1)).toBe(html(t.markdown));
    expect(s2).toBe(s1);
  });
});
