#!/usr/bin/env node
/**
 * Build the SQL that imports the public site's published Markdown into the REMOTE studio database,
 * without touching your local studio database or Cloudflare:
 *
 *   node scripts/seed-sql.mjs <out.sql>        (from studio/worker)
 *   npx wrangler d1 execute alanjones-studio --remote --file=<out.sql>     (DEPLOY.md step 7)
 *
 * It seeds a throwaway local D1 with scripts/seed.ts (which checks every document byte for byte),
 * exports its rows with `wrangler d1 export --no-schema`, and drops the bookkeeping rows
 * (`d1_migrations`, `sqlite_sequence`) that the remote database already has from
 * `wrangler d1 migrations apply`. The output holds only content that is already public (the site's
 * own src/content); no drafts. Apply it to a freshly migrated, empty database only.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = process.argv[2];
if (!out) {
  console.error("usage: node scripts/seed-sql.mjs <out.sql>");
  process.exit(2);
}
const wrangler = path.join(ROOT, "../node_modules/wrangler/bin/wrangler.js");
const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
// Local D1 state is keyed by database_id, so the temp config must use the same id seed.ts writes to.
const dbId = /"database_id"\s*:\s*"([0-9a-f-]{36})"/.exec(fs.readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8"))?.[1];
if (!dbId) throw new Error("no database_id in wrangler.jsonc");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-seed-sql-"));
try {
  // A minimal config in the temp dir, so `d1 export --local` reads the temp state (it has no --persist-to).
  fs.cpSync(path.join(ROOT, "migrations"), path.join(tmp, "migrations"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "wrangler.jsonc"), JSON.stringify({ name: "alanjones-studio-seed", compatibility_date: "2026-12-01", d1_databases: [{ binding: "DB", database_name: "alanjones-studio", database_id: dbId, migrations_dir: "migrations" }] }));
  execFileSync(process.execPath, [path.join(ROOT, "scripts/seed.ts"), "--persist", path.join(tmp, ".wrangler/state")], { cwd: ROOT, env, stdio: "inherit" });
  execFileSync(process.execPath, [wrangler, "d1", "export", "alanjones-studio", "--local", "--no-schema", "--output=seed.sql"], { cwd: tmp, env, stdio: ["ignore", "ignore", "inherit"] });
  const lines = fs.readFileSync(path.join(tmp, "seed.sql"), "utf8").split("\n");
  const kept = lines.filter((l) => !/^INSERT INTO "(d1_migrations|sqlite_sequence)"/.test(l));
  fs.writeFileSync(out, kept.join("\n"));
  const docs = kept.filter((l) => l.startsWith('INSERT INTO "documents"')).length;
  console.log(`Wrote ${out}: ${docs} documents, ${kept.filter((l) => l.startsWith("INSERT")).length} rows.`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
