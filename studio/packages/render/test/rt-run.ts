import spec from "commonmark-spec";
import { parseBlocks } from "../src/block.ts";
import { serialize } from "../src/serialize.ts";
import { HtmlRenderer } from "../src/html.ts";
const html = (md: string) => new HtmlRenderer({ dialect: "spec", rawHtml: "trusted" }).render(parseBlocks(md).tree);
let semantic = 0, idem = 0, bytes = 0; const fails: any[] = [];
for (const t0 of spec.tests) {
  const md = t0.markdown.replace(/→/g, "\t");
  const s1 = serialize(parseBlocks(md).tree);
  const s2 = serialize(parseBlocks(s1).tree);
  const ok = html(md) === html(s1);
  if (ok) semantic++; else fails.push({ n: t0.number, md, s1, a: html(md), b: html(s1) });
  if (s1 === s2) idem++; else fails.push({ n: t0.number, kind: "idem", s1, s2 });
  if (s1 === md || s1 === md + "\n") bytes++;
}
console.log({ total: spec.tests.length, semantic, idem, bytes });
for (const f of fails.slice(0, Number(process.argv[2] ?? 10))) console.log(JSON.stringify(f));
