// Median across runs of perf-<n>.json / perf-mobile-<n>.json → perf-summary.json
const fs = require("node:fs"), path = require("node:path");
const dir = path.join(__dirname, "../test/results");
const med = (xs) => { const s = xs.filter((x) => typeof x === "number").sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
const out = {};
for (const kind of ["desktop", "mobile"]) {
  const files = fs.readdirSync(dir).filter((f) => (kind === "mobile" ? /^perf-mobile-\d+\.json$/ : /^perf-\d+\.json$/).test(f));
  const runs = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
  out[kind] = {};
  for (const ed of runs[0].map((r) => r.editor)) {
    const rs = runs.map((run) => run.find((r) => r.editor === ed));
    const keys = Object.keys(rs[0]).filter((k) => typeof rs[0][k] === "number");
    out[kind][ed] = Object.fromEntries(keys.map((k) => [k, Math.round(med(rs.map((r) => r[k])) * 10) / 10]));
    out[kind][ed].runs = rs.length;
    out[kind][ed].allEditsPresent = rs.every((r) => r.editPresent);
    if (ed === "pm") out[kind][ed].undoAcrossModes = rs.every((r) => r.undoAcrossModes);
    if (kind === "mobile") out[kind][ed].horizontalOverflow = rs.some((r) => r.horizontalOverflow);
    out[kind][ed].errors = rs.flatMap((r) => r.errors);
  }
}
fs.writeFileSync(path.join(dir, "perf-summary.json"), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
