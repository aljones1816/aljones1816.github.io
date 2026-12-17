import fs from "node:fs";
import path from "node:path";
export const REPO = path.resolve(__dirname, "../../../..");
export const CORPUS = path.resolve(__dirname, "../../../corpus");
export function corpusFiles(): Array<{ name: string; source: string }> {
  const out: Array<{ name: string; source: string }> = [];
  for (const dir of [path.join(REPO, "fixtures/content/notes"), CORPUS]) {
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) out.push({ name: f, source: fs.readFileSync(path.join(dir, f), "utf8") });
  }
  return out;
}
export function repoMarkdown(): Array<{ name: string; source: string }> {
  const out: Array<{ name: string; source: string }> = [];
  const base = path.join(REPO, "fixtures/content");
  for (const c of fs.readdirSync(base)) {
    const d = path.join(base, c);
    if (!fs.statSync(d).isDirectory()) continue;
    for (const f of fs.readdirSync(d).filter((f) => f.endsWith(".md"))) out.push({ name: `${c}/${f}`, source: fs.readFileSync(path.join(d, f), "utf8") });
  }
  return out;
}
