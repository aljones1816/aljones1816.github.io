/** Line diff (LCS) with hunk collapsing, for revision comparison and the publish summary. */
import type { DiffLine } from "../api/types.ts";

export function diffLines(a: string[], b: string[]): DiffLine[] {
  // Trim the common prefix/suffix first: edits are usually local, which keeps the table small.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const A = a.slice(start, endA);
  const B = b.slice(start, endB);
  const mid: DiffLine[] = [];
  if (A.length * B.length > 4_000_000) {
    // Pathological size: report as a replacement rather than stalling the UI.
    A.forEach((t) => mid.push({ op: "del", text: t }));
    B.forEach((t) => mid.push({ op: "add", text: t }));
  } else {
    const n = A.length;
    const m = B.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) {
        mid.push({ op: "same", text: A[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) mid.push({ op: "del", text: A[i++] });
      else mid.push({ op: "add", text: B[j++] });
    }
    while (i < n) mid.push({ op: "del", text: A[i++] });
    while (j < m) mid.push({ op: "add", text: B[j++] });
  }
  return [...a.slice(0, start).map((t) => ({ op: "same" as const, text: t })), ...mid, ...a.slice(endA).map((t) => ({ op: "same" as const, text: t }))];
}

/** Group a diff into hunks with `context` unchanged lines around each change. */
export function hunks(lines: DiffLine[], context = 1): DiffLine[][] {
  const keep = new Uint8Array(lines.length);
  lines.forEach((l, i) => {
    if (l.op === "same") return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = 1;
  });
  const out: DiffLine[][] = [];
  let cur: DiffLine[] | null = null;
  lines.forEach((l, i) => {
    if (!keep[i]) return void (cur = null);
    if (!cur) out.push((cur = []));
    cur.push(l);
  });
  return out;
}

/** Count changed blocks (blank-line separated chunks) between two Markdown bodies. */
export function blockDelta(before: string, after: string) {
  const split = (s: string) => s.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const d = diffLines(split(before), split(after));
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (let i = 0; i < d.length; i++) {
    if (d[i].op === "del" && d[i + 1]?.op === "add") {
      changed++;
      i++;
    } else if (d[i].op === "add") added++;
    else if (d[i].op === "del") removed++;
  }
  return { added, removed, changed };
}
