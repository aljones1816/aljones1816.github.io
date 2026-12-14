import { describe, it, expect } from "vitest";
import { splitFrontmatter, normalize, parseMarkdown, canonicalKey, renderMarkdown } from "@survey-studio/render";
import { markdownToDoc, docToMarkdown } from "../src/pm/convert.ts";
import { schema } from "../src/pm/schema.ts";
import { corpusFiles, lineDiff } from "./corpus.ts";
import type { Node as PMNode } from "prosemirror-model";

/** Drop remembered sources: every block is re-serialized, as if the author had edited all of it. */
export const stripSrc = (doc: PMNode): PMNode => {
  const json = doc.toJSON();
  const walk = (n: any) => {
    if (n.attrs && "src" in n.attrs) n.attrs.src = null;
    n.content?.forEach(walk);
  };
  walk(json);
  return schema.nodeFromJSON(json);
};

const sem = (md: string) => canonicalKey(parseMarkdown(md));

describe("direct ProseMirror: Markdown -> PM -> Markdown", () => {
  for (const { name, source } of corpusFiles()) {
    const { body } = splitFrontmatter(source);
    it(`${name}: byte-identical with block preservation, no block re-serialized`, () => {
      const stats = { preserved: 0, reserialized: 0 };
      expect(docToMarkdown(markdownToDoc(body), stats)).toBe(body);
      expect(stats.reserialized).toBe(0);
    });
    it(`${name}: fully re-serialized is semantically identical, idempotent, and renders identically`, async () => {
      const out = docToMarkdown(stripSrc(markdownToDoc(body)));
      expect(sem(out)).toBe(sem(body));
      expect(docToMarkdown(stripSrc(markdownToDoc(out)))).toBe(out);
      expect((await renderMarkdown(out)).html).toBe((await renderMarkdown(body)).html);
    });
    it(`${name}: fully re-serialized differs from canonical form only in entity spelling`, () => {
      const out = docToMarkdown(stripSrc(markdownToDoc(body)));
      const diffs = lineDiff(normalize(body), out);
      for (const d of diffs) expect(d.a).toMatch(/&[#\w]+;/);
    });
  }
});
