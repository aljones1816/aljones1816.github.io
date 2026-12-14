// Builds each option in isolation (minified, ES2022) and reports raw + gzip bytes of all JS emitted.
// KaTeX is a lazy chunk of the renderer; it is reported separately.
import { build } from "vite";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
const here = path.dirname(new URL(import.meta.url).pathname);
const out = {};
for (const f of fs.readdirSync(path.join(here, "entries"))) {
  const name = f.replace(/\.ts$/, "");
  const dir = path.join(process.env.OUT ?? "/tmp/bundle-sizes", name);
  await build({ root: path.join(here, ".."), logLevel: "silent", configFile: false, build: { outDir: dir, emptyOutDir: true, target: "es2022", minify: true, rolldownOptions: { input: path.join(here, "entries", f), preserveEntrySignatures: "strict" } } });
  const files = fs.readdirSync(path.join(dir, "assets")).filter((x) => x.endsWith(".js"));
  const sizes = files.map((x) => { const b = fs.readFileSync(path.join(dir, "assets", x)); return { file: x, raw: b.length, gz: zlib.gzipSync(b, { level: 9 }).length }; });
  const katex = sizes.filter((s) => /katex/i.test(s.file));
  const main = sizes.filter((s) => !/katex/i.test(s.file));
  out[name] = { rawKB: +(main.reduce((a, s) => a + s.raw, 0) / 1024).toFixed(1), gzKB: +(main.reduce((a, s) => a + s.gz, 0) / 1024).toFixed(1), ...(katex.length ? { katexLazyGzKB: +(katex.reduce((a, s) => a + s.gz, 0) / 1024).toFixed(1) } : {}) };
}
console.log(JSON.stringify(out, null, 2));
fs.writeFileSync(path.join(here, "../test/results/bundle-sizes.json"), JSON.stringify(out, null, 2));
