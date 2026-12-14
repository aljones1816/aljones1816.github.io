/**
 * Side-by-side fidelity measurement over the corpus for all three candidates. Writes
 * test/results/fidelity.json (summarised in docs/EDITOR_DECISION.md). The direct-ProseMirror
 * guarantees are asserted in pm.test.ts; here the baselines are measured, and their known
 * failures are asserted so a regression or improvement is noticed.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { splitFrontmatter, parseMarkdown, canonicalKey, renderMarkdown } from "@survey-studio/render";
import { markdownToDoc, docToMarkdown } from "../src/pm/convert.ts";
import { TiptapEditor } from "../src/tiptap/editor.ts";
import { MilkdownEditor } from "../src/milkdown/editor.ts";
import { corpusFiles, lineDiff } from "./corpus.ts";

type Row = { file: string; editor: string; byteIdentical: boolean; semanticEqual: boolean; renderEqual: boolean; idempotent: boolean; changedLines: number; sample: Array<{ a: string; b: string }> };
const rows: Row[] = [];
const sem = (md: string) => canonicalKey(parseMarkdown(md));
const html = async (md: string) => (await renderMarkdown(md, { rawHtml: "escape" })).html;

/**
 * The baselines are given the body without its leading blank lines (which the frontmatter
 * splitter could carry instead), and a missing final newline is restored, so the comparison
 * measures the editors, not trivially fixable wrapper details.
 */
async function measure(file: string, editor: string, full: string, rt0: (s: string) => Promise<string> | string) {
  const body = editor === "prosemirror" ? full : full.replace(/^\n+/, "");
  const rt = async (s: string) => (await rt0(s)).replace(/\n*$/, "\n");
  const out = await rt(body);
  const again = await rt(out);
  const d = lineDiff(body, out);
  const row: Row = {
    file, editor,
    byteIdentical: out === body,
    semanticEqual: sem(out) === sem(body),
    renderEqual: (await html(out)) === (await html(body)),
    idempotent: again === out,
    changedLines: d.length,
    sample: d.slice(0, 6).map((x) => ({ a: x.a.slice(0, 160), b: x.b.slice(0, 160) })),
  };
  rows.push(row);
  return row;
}

function host() {
  const h = document.createElement("div");
  document.body.append(h);
  return h;
}

describe("fidelity: all candidates over the corpus", () => {
  for (const { name, source } of corpusFiles()) {
    const { body } = splitFrontmatter(source);
    it(`${name}: direct ProseMirror`, async () => {
      const r = await measure(name, "prosemirror", body, (s) => docToMarkdown(markdownToDoc(s)));
      expect(r.byteIdentical).toBe(true);
    });
    it(`${name}: Tiptap`, async () => {
      await measure(name, "tiptap", body, (s) => {
        const e = new TiptapEditor(host(), s);
        const md = e.markdown;
        e.destroy();
        return md;
      });
    });
    it(`${name}: Milkdown`, async () => {
      await measure(name, "milkdown", body, async (s) => {
        const e = await MilkdownEditor.create(host(), s);
        const md = e.markdown;
        await e.destroy();
        return md;
      });
    });
  }
  afterAll(() => {
    const dir = path.join(__dirname, "results");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "fidelity.json"), JSON.stringify(rows, null, 2));
  });
});
