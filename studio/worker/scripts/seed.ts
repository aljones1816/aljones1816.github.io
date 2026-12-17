/**
 * Import the content snapshot (fixtures/content/<collection>/<slug>.md) into the LOCAL D1 as
 * published documents. Each document's first revision is kind "import" and its source is the
 * file's exact bytes; the script reads every one back and fails unless it matches byte for byte.
 *
 *   node scripts/seed.ts [--content <dir>] [--persist <dir>]
 *
 * Idempotent: documents that already exist (same id, or same collection + slug) are left alone,
 * so re-running never overwrites drafts. Local state lives in studio/worker/.wrangler/ (gitignored);
 * nothing is written into the repository. Stop `wrangler dev` before seeding.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";
import { createDocument } from "../src/store.ts";
import { HttpError } from "../src/http.ts";
import { COLLECTIONS, SLUG_RE, type Collection } from "../src/validate.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? path.resolve(args[i + 1]) : dflt;
};
const CONTENT = opt("--content", path.resolve(ROOT, "../../fixtures/content"));
const PERSIST = opt("--persist", path.join(ROOT, ".wrangler/state"));

const wrangler = path.join(ROOT, "../node_modules/wrangler/bin/wrangler.js");
execFileSync(process.execPath, [wrangler, "d1", "migrations", "apply", "alanjones-studio", "--local", "--persist-to", PERSIST], { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CI: "1" } });

const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: path.join(ROOT, "wrangler.jsonc"), persist: { path: path.join(PERSIST, "v3") } });
const db = proxy.env.DB;
let imported = 0;
let skipped = 0;
const failures: string[] = [];
try {
  for (const collection of COLLECTIONS) {
    const dir = path.join(CONTENT, collection);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
      const slug = file.slice(0, -3);
      if (!SLUG_RE.test(slug)) {
        failures.push(`${collection}/${file}: file name is not a valid slug`);
        continue;
      }
      const bytes = fs.readFileSync(path.join(dir, file));
      const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (!Buffer.from(source, "utf8").equals(bytes)) {
        failures.push(`${collection}/${file}: not round-trippable UTF-8`);
        continue;
      }
      const id = `${collection}-${slug}`;
      const exists = await db.prepare("SELECT id FROM documents WHERE id = ? OR (collection = ? AND slug = ?)").bind(id, collection, slug).first<{ id: string }>();
      if (exists) {
        skipped++;
      } else {
        try {
          await createDocument(db, { id, collection: collection as Collection, slug, source, kind: "import", published: true });
          imported++;
        } catch (e) {
          failures.push(`${collection}/${file}: ${e instanceof HttpError ? e.message : String(e)}`);
          continue;
        }
      }
      // Verify byte for byte against the import revision (whether imported now or earlier).
      const rev = await db
        .prepare("SELECT r.source, r.kind FROM revisions r JOIN documents d ON d.id = r.doc_id WHERE d.collection = ? AND d.slug = ? AND r.kind = 'import' ORDER BY r.version LIMIT 1")
        .bind(collection, slug)
        .first<{ source: string; kind: string }>();
      if (!rev) failures.push(`${collection}/${file}: no import revision (document existed before seeding)`);
      else if (!Buffer.from(rev.source, "utf8").equals(bytes)) failures.push(`${collection}/${file}: import revision differs from the file`);
    }
  }
} finally {
  await proxy.dispose();
}
console.log(`Seeded local D1 from ${path.relative(process.cwd(), CONTENT) || "."}: ${imported} imported, ${skipped} already present.`);
if (failures.length) {
  console.error(`Problems:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
