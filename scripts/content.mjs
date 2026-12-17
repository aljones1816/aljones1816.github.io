#!/usr/bin/env node
// The site's content comes from Survey Studio (studio/docs/PUBLISHING.md). This script writes it
// where Astro reads it, before a build:
//
//   src/content/<collection>/<slug>.md   the published revision of every published document
//   public/media/<id>/<file>, media.json the web copies of every image a published document uses
//   src/data/redirects.json              old URL → new URL, from renames
//   src/content/.source.json             where all of this came from
//
// None of these paths are in git. Commands:
//
//   node scripts/content.mjs pull       from the studio's database and image bucket, over the
//                                       Cloudflare API (needs CLOUDFLARE_API_TOKEN with D1 and R2
//                                       read, and CLOUDFLARE_ACCOUNT_ID). The deploy workflow runs it.
//   node scripts/content.mjs fixtures   from fixtures/content/: a snapshot of the site's content as
//                                       it was when it moved into the studio. For pull-request
//                                       checks and offline work only; never deployed.
//   node scripts/content.mjs ensure     fixtures, unless content is already there (npm run dev,
//                                       build and check call this first).
//   node scripts/content.mjs verify     fails unless the current content was pulled from the studio
//                                       (the deploy workflow checks this before deploying).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTENT = path.join(ROOT, "src/content");
const MEDIA = path.join(ROOT, "public/media");
const REDIRECTS = path.join(ROOT, "src/data/redirects.json");
const SOURCE = path.join(CONTENT, ".source.json");
const FIXTURES = path.join(ROOT, "fixtures/content");
const COLLECTIONS = ["notes", "projects", "workbench", "pages"];
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MEDIA_ID_RE = /^[a-f0-9]{16}$/;
const FILE_RE = /^\d{2,4}\.(webp|jpg|png)$/;
const BUCKET = "alanjones-studio-media";

const log = (m) => console.log(`content: ${m}`);
const fail = (m) => {
  console.error(`content: ${m}`);
  process.exit(1);
};

function reset() {
  fs.rmSync(CONTENT, { recursive: true, force: true });
  fs.rmSync(MEDIA, { recursive: true, force: true });
  for (const c of COLLECTIONS) fs.mkdirSync(path.join(CONTENT, c), { recursive: true });
}

function writeRedirects(map) {
  const sorted = {};
  for (const k of Object.keys(map).sort()) sorted[k] = map[k];
  fs.writeFileSync(REDIRECTS, JSON.stringify(sorted, null, 2) + "\n");
}

function writeSource(info) {
  fs.writeFileSync(SOURCE, JSON.stringify({ ...info, at: new Date().toISOString() }, null, 2) + "\n");
}

function fixtures() {
  if (!fs.existsSync(FIXTURES)) fail(`no fixtures at ${path.relative(ROOT, FIXTURES)}`);
  reset();
  let n = 0;
  for (const c of COLLECTIONS) {
    const dir = path.join(FIXTURES, c);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md"))) {
      fs.copyFileSync(path.join(dir, f), path.join(CONTENT, c, f));
      n++;
    }
  }
  writeRedirects({});
  writeSource({ source: "fixtures", documents: n, media: 0, redirects: 0 });
  log(`${n} documents from fixtures/content (test data: not the live content)`);
}

// ---------------------------------------------------------------- the studio, over the Cloudflare API

function databaseId() {
  if (process.env.STUDIO_D1_ID) return process.env.STUDIO_D1_ID;
  const cfg = fs.readFileSync(path.join(ROOT, "studio/worker/wrangler.jsonc"), "utf8");
  const m = /"database_id":\s*"([0-9a-f-]{36})"/.exec(cfg);
  if (!m) fail("no database_id in studio/worker/wrangler.jsonc");
  return m[1];
}

async function api(pathname, init = {}) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) fail("pull needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID");
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}${pathname}`;
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
    } catch (e) {
      if (attempt < 4) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
        continue;
      }
      fail(`Cloudflare API unreachable: ${e.message}`);
    }
    if ((res.status >= 500 || res.status === 429) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    return res;
  }
}

async function query(sql, params = []) {
  const res = await api(`/d1/database/${databaseId()}/query`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sql, params }) });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) fail(`D1 query failed (${res.status}): ${JSON.stringify(body?.errors ?? body)}`);
  return body.result[0].results;
}

async function object(key) {
  const res = await api(`/r2/buckets/${BUCKET}/objects/${encodeURIComponent(key)}`);
  if (!res.ok) fail(`could not read ${key} from R2 (${res.status}). The build's Cloudflare token needs R2 read on ${BUCKET}.`);
  return Buffer.from(await res.arrayBuffer());
}

// Every pull checks it can read the image bucket, even when no published document uses an image,
// so a token without R2 read fails the deploy now rather than on the first published image.
async function checkBucket() {
  const res = await api(`/r2/buckets/${BUCKET}/objects?per_page=1`);
  if (!res.ok) fail(`could not read the ${BUCKET} R2 bucket (${res.status}). The build's Cloudflare token needs Workers R2 Storage: Read.`);
}

async function pull() {
  await checkBucket();
  const docs = await query(
    "SELECT d.collection, d.published_path AS path, d.published_media AS media, r.source FROM documents d JOIN revisions r ON r.id = d.published_revision_id WHERE d.published_revision_id IS NOT NULL ORDER BY d.collection, d.published_path",
  );
  // The redirects table arrives with the studio's migration 0003; until the studio has deployed it
  // there can be no redirects (only the studio writes them), so a missing table means none.
  const hasRedirects = (await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'redirects'")).length > 0;
  if (!hasRedirects) log("the studio has no redirects table yet (migration 0003 not applied): no redirects");
  const redirects = hasRedirects ? await query("SELECT from_path, to_path FROM redirects ORDER BY from_path") : [];
  // Refuse anything that would write outside its folder or that the site could not have published.
  const files = [];
  const mediaIds = new Set();
  for (const d of docs) {
    const m = /^src\/content\/(notes|projects|workbench|pages)\/([a-z0-9-]+)\.md$/.exec(d.path ?? "");
    if (!m || m[1] !== d.collection || !SLUG_RE.test(m[2])) fail(`unexpected published path ${JSON.stringify(d.path)}`);
    if (typeof d.source !== "string" || !d.source.startsWith("---\n")) fail(`${d.path}: published source has no frontmatter`);
    files.push({ collection: m[1], slug: m[2], source: d.source });
    for (const id of JSON.parse(d.media || "[]")) {
      if (!MEDIA_ID_RE.test(id)) fail(`${d.path}: bad media id ${JSON.stringify(id)}`);
      mediaIds.add(id);
    }
  }
  if (files.length === 0) fail("the studio has no published documents: refusing to build an empty site");
  for (const p of ["home", "now"]) if (!files.some((f) => f.collection === "pages" && f.slug === p)) fail(`the studio has no published pages/${p}: the site cannot build without it`);
  const map = {};
  for (const r of redirects) {
    if (!/^\/[a-z0-9/-]*$/.test(r.from_path) || !/^\/[a-z0-9/#-]*$/.test(r.to_path)) fail(`unexpected redirect ${JSON.stringify(r)}`);
    map[r.from_path] = r.to_path;
  }
  const media = mediaIds.size ? await query(`SELECT id, width, height, files FROM media WHERE id IN (${[...mediaIds].map(() => "?").join(", ")})`, [...mediaIds]) : [];
  if (media.length !== mediaIds.size) fail(`published documents use ${mediaIds.size} images, but the media table has ${media.length} of them`);

  reset();
  for (const f of files) fs.writeFileSync(path.join(CONTENT, f.collection, `${f.slug}.md`), f.source);
  let fileCount = 0;
  for (const m of media) {
    const list = JSON.parse(m.files);
    const dir = path.join(MEDIA, m.id);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of list) {
      if (!FILE_RE.test(f.name)) fail(`media ${m.id}: bad file name ${JSON.stringify(f.name)}`);
      if (!f.uploaded) fail(`media ${m.id}: ${f.name} was never uploaded`);
      fs.writeFileSync(path.join(dir, f.name), await object(`media/${m.id}/${f.name}`));
      fileCount++;
    }
    // The manifest the site's renderer reads (src/lib/render-resolvers.mjs), as the studio wrote it.
    const manifest = { v: 1, id: m.id, width: m.width, height: m.height, files: list.slice().sort((a, b) => a.width - b.width).map((f) => ({ name: f.name, width: f.width, height: f.height, type: f.type, bytes: f.bytes })) };
    fs.writeFileSync(path.join(dir, "media.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
  writeRedirects(map);
  writeSource({ source: "studio", documents: files.length, media: media.length, redirects: redirects.length });
  log(`${files.length} documents, ${media.length} images (${fileCount} files), ${redirects.length} redirects from the studio`);
}

function current() {
  try {
    return JSON.parse(fs.readFileSync(SOURCE, "utf8"));
  } catch {
    return null;
  }
}

const cmd = process.argv[2];
if (cmd === "pull") await pull();
else if (cmd === "fixtures") fixtures();
else if (cmd === "ensure") {
  const c = current();
  if (c) log(`using content from ${c.source === "studio" ? "the studio" : "fixtures (test data)"}, written ${c.at}`);
  else {
    log("no content yet: copying fixtures. For the live content run: npm run content:pull");
    fixtures();
  }
} else if (cmd === "verify") {
  const c = current();
  if (c?.source !== "studio") fail(`content came from ${c ? c.source : "nowhere"}, not the studio: refusing to deploy`);
  log(`verified: ${c.documents} documents from the studio`);
} else fail("usage: node scripts/content.mjs pull | fixtures | ensure | verify");
