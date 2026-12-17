import fs from "node:fs";
import path from "node:path";
export const REPO = path.resolve(__dirname, "../../../..");
export const CORPUS = path.resolve(__dirname, "../../../corpus");
export function corpusFiles(): Array<{ name: string; source: string }> {
  const out: Array<{ name: string; source: string }> = [];
  for (const dir of [path.join(REPO, "fixtures/content/notes"), path.join(REPO, "fixtures/content/pages"), CORPUS]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) out.push({ name: path.basename(dir) + "/" + f, source: fs.readFileSync(path.join(dir, f), "utf8") });
  }
  return out;
}
/** Line diff (LCS). Returns changed hunks as {a: removed lines, b: added lines}, joined by "\n". */
export function lineDiff(a: string, b: string): Array<{ a: string; b: string }> {
  if (a === b) return [];
  const A = a.split("\n"), B = b.split("\n");
  const n = A.length, m = B.length;
  const L: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: Array<{ a: string; b: string }> = [];
  let i = 0, j = 0, ra: string[] = [], rb: string[] = [];
  const flush = () => {
    if (ra.length || rb.length) out.push({ a: ra.join("\n"), b: rb.join("\n") });
    ra = []; rb = [];
  };
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { flush(); i++; j++; }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) rb.push(B[j++]);
    else ra.push(A[i++]);
  }
  flush();
  return out;
}
