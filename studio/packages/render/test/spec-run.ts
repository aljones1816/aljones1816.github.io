import spec from "commonmark-spec";
import { parseBlocks } from "../src/block.ts";
import { HtmlRenderer } from "../src/html.ts";
export function renderSpec(md: string) {
  const { tree } = parseBlocks(md, { autolinkLiterals: false });
  return new HtmlRenderer({ dialect: "spec", rawHtml: "trusted" }).render(tree) ;
}
export function normalizeHtml(h: string) {
  return h.replace(/\n+/g, "\n").replace(/>\s*\n\s*</g, "><").trim();
}
if (process.argv[2] === "run") {
  let pass = 0; const fails: any[] = [];
  const bySection: Record<string, [number, number]> = {};
  for (const t0 of spec.tests) { const t = { ...t0, markdown: t0.markdown.replace(/→/g, "\t"), html: t0.html.replace(/→/g, "\t") };
    let out: string; try { out = renderSpec(t.markdown); } catch (e) { out = "ERR " + e; }
    const ok = normalizeHtml(out) === normalizeHtml(t.html);
    bySection[t.section] ??= [0, 0]; bySection[t.section][1]++;
    if (ok) { pass++; bySection[t.section][0]++; } else fails.push({ n: t.number, s: t.section, md: t.markdown, exp: t.html, got: out });
  }
  console.log(`pass ${pass}/${spec.tests.length}`);
  for (const [s, [p, n]] of Object.entries(bySection)) if (p !== n) console.log(`  ${s}: ${p}/${n}`);
  const k = Number(process.argv[3] ?? 0);
  for (const f of fails.slice(0, k)) console.log(JSON.stringify(f));
}
