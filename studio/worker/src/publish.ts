/**
 * Publishing: one document (and the media it uses) becomes one commit on the public repository.
 * Design and threat model: studio/docs/PUBLISHING.md. In short:
 *
 *   prepare  POST /api/documents/:id/publish/prepare  {publishId, baseVersion, kind}
 *            Freezes exactly what will be written (the Markdown at baseVersion, the derivatives of
 *            the media it references, their manifests) into a `publish_jobs` row. Nothing else can
 *            enter the commit: the plan is built from this document's own source, server-side.
 *   blobs    POST /api/publish/:pid/blobs   (repeat until remaining = 0)
 *            Uploads image blobs from R2 to GitHub in batches that respect the Workers Free limits
 *            (50 subrequests, 10 ms CPU). Blobs are content-addressed and invisible until a commit
 *            references them, so this step changes nothing public.
 *   commit   POST /api/publish/:pid/commit
 *            Reads the branch head, checks the files it will overwrite are still what the studio
 *            last wrote, creates one tree on top of the head and one commit, and moves the branch
 *            with a fast-forward-only ref update. If the branch moved in between, it starts again
 *            on the new head (at most MAX_ATTEMPTS times). Never forces.
 *
 * Atomicity: only the final ref update changes the repository. Any failure before it leaves the
 * branch exactly as it was. Idempotency: the commit message carries `Studio-Publish: <publishId>`;
 * a retried commit step first looks for that trailer on the branch, so a lost response never
 * produces a second commit. The publish is then recorded in D1 (revision, commit sha, hash).
 */
import { HttpError } from "./http.ts";
import { GitHub, GitHubError, gitBlobSha, toBase64, type TreeEntry } from "./github.ts";
import { parseFrontmatter, splitFrontmatter } from "../../packages/render/src/frontmatter.ts";
import { mediaRefs } from "../../packages/render/src/resolvers.ts";
import { publishErrors } from "../../packages/render/src/publishcheck.ts";
import { files as mediaFiles, type MediaRow } from "./media.ts";
import { newId } from "./derive.ts";

/** Blob uploads per `blobs` call: subrequests (limit 50, leaving room for retries)... */
export const BLOB_BATCH = 30;
/** ...and raw bytes per call, which bounds the CPU spent base64-encoding (native, ~1 ms per MB). */
export const BLOB_BATCH_BYTES = 4 * 1024 * 1024;
/** How many times the commit step rebases onto a branch that moved underneath it. */
export const MAX_ATTEMPTS = 3;
/** Images one document may publish (keeps a single plan and its media.json files small). */
export const MAX_MEDIA = 60;
export const REDIRECTS_PATH = "src/data/redirects.json";
export const TRAILER = "Studio-Publish";

const DIRS = { notes: "src/content/notes", projects: "src/content/projects", workbench: "src/content/workbench", pages: "src/content/pages" } as const;
type Collection = keyof typeof DIRS;

export interface PlanWrite {
  path: string;
  gitSha: string;
  /** Bytes in R2 (images), or inline UTF-8 text (Markdown, manifests). */
  r2?: string;
  content?: string;
  bytes: number;
  uploaded: boolean;
}

export interface Plan {
  writes: PlanWrite[];
  deletes: string[];
  /** What each overwritten or deleted path must hold at the head (git blob sha), or null: absent. */
  expect: { path: string; sha: string | null }[];
  /** Old URL → new URL, written into src/data/redirects.json (slug rename). */
  redirect: { from: string; to: string } | null;
  /** This document's public URL path (any redirect *from* it is removed: the page exists again). */
  urlPath: string | null;
  mediaIds: string[];
  /** Media directories whose files are deleted because no published document uses them any more. */
  dropMedia: string[];
  message: string;
  attempted: boolean;
}

interface JobRow {
  id: string;
  doc_id: string;
  kind: "publish" | "unpublish";
  base_version: number;
  content_hash: string;
  snapshot: string;
  path: string;
  plan: string;
  status: "prepared" | "recorded" | "failed";
  commit_sha: string | null;
  revision_id: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

interface DocRow {
  id: string;
  collection: Collection;
  slug: string;
  source: string;
  content_hash: string;
  version: number;
  title: string;
  published_revision_id: string | null;
  published_path: string | null;
  published_media: string;
}

export interface PublishEnv {
  PUBLIC_SITE_URL?: string;
  GITHUB_REPO?: string;
}

const parseList = (s: string): string[] => {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

/** Refuse a document the studio's publish checks would block (422, every error listed). */
function gate(collection: Collection, slug: string, source: string, publishedSlug: string | null) {
  const errors = publishErrors(collection, slug, source, { publishedSlug });
  if (errors.length) throw new HttpError(422, "not_publishable", `This document cannot be published: ${errors[0]}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ""}`, { errors: errors.slice(0, 20) });
}

/** Public URL path of a document (what a redirect points at). */
export function urlPath(collection: Collection, slug: string): string | null {
  if (collection === "notes") return `/notes/${slug}/`;
  if (collection === "projects") return `/projects/${slug}/`;
  if (collection === "pages") return slug === "home" ? "/" : `/${slug}/`;
  return null; // workbench entries are anchors on /workbench/: no page of their own to redirect
}

export const repoPath = (collection: Collection, slug: string) => `${DIRS[collection]}/${slug}.md`;

function jobOut(j: JobRow, env: PublishEnv) {
  const plan = JSON.parse(j.plan) as Plan;
  const pending = plan.writes.filter((w) => w.r2 && !w.uploaded);
  return {
    publishId: j.id,
    docId: j.doc_id,
    kind: j.kind,
    status: j.status,
    path: j.path,
    commit: j.commit_sha,
    commitUrl: j.commit_sha && env.GITHUB_REPO ? `https://github.com/${env.GITHUB_REPO}/commit/${j.commit_sha}` : null,
    revisionId: j.revision_id,
    error: j.error,
    files: plan.writes.map((w) => ({ path: w.path, bytes: w.bytes, uploaded: w.uploaded || !w.r2 })),
    deletes: plan.deletes,
    redirect: plan.redirect,
    blobs: { total: plan.writes.filter((w) => w.r2).length, remaining: pending.length, remainingBytes: pending.reduce((n, w) => n + w.bytes, 0) },
  };
}

async function job(db: D1Database, pid: string): Promise<JobRow> {
  const j = await db.prepare("SELECT * FROM publish_jobs WHERE id = ?").bind(pid).first<JobRow>();
  if (!j) throw new HttpError(404, "not_found", `No publish "${pid}".`);
  return j;
}

export async function getJob(db: D1Database, pid: string, env: PublishEnv) {
  return jobOut(await job(db, pid), env);
}

/** Media files of `ids` that the studio has written to the repository (from published_files). */
async function repoMediaPaths(db: D1Database, ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) {
    const { results } = await db.prepare("SELECT path FROM published_files WHERE path LIKE ?").bind(`public/media/${id}/%`).all<{ path: string }>();
    out.push(...results.map((r) => r.path));
  }
  return out;
}

/** Media ids still used by the published copy of any *other* document. */
async function mediaUsedElsewhere(db: D1Database, docId: string, ids: string[]): Promise<Set<string>> {
  const used = new Set<string>();
  if (!ids.length) return used;
  const { results } = await db.prepare("SELECT published_media FROM documents WHERE id != ? AND published_media != '[]'").bind(docId).all<{ published_media: string }>();
  for (const r of results) for (const id of parseList(r.published_media)) if (ids.includes(id)) used.add(id);
  return used;
}

/** What the repository should hold at `path` if nobody changed it outside the studio. */
async function expectedSha(db: D1Database, doc: DocRow, path: string): Promise<string | null> {
  const rec = await db.prepare("SELECT git_sha FROM published_files WHERE path = ?").bind(path).first<{ git_sha: string }>();
  if (rec) return rec.git_sha;
  if (!doc.published_revision_id) return null;
  // Imported from the repository (or published before this table existed): the published revision
  // is the file's exact bytes, so its git blob id is computable.
  const pub = await db.prepare("SELECT source FROM revisions WHERE id = ?").bind(doc.published_revision_id).first<{ source: string }>();
  return pub ? gitBlobSha(pub.source) : null;
}

function manifest(m: MediaRow): string {
  const fs = mediaFiles(m)
    .slice()
    .sort((a, b) => a.width - b.width)
    .map((f) => ({ name: f.name, width: f.width, height: f.height, type: f.type, bytes: f.bytes }));
  return JSON.stringify({ v: 1, id: m.id, width: m.width, height: m.height, files: fs }, null, 2) + "\n";
}

export interface PrepareInput {
  publishId: string;
  baseVersion: number;
  kind: "publish" | "unpublish";
}

/**
 * Build and store the plan. Idempotent on publishId. The plan contains only: this document's
 * Markdown, the derivatives and manifests of the media its source references, the redirect map
 * (on a rename), and deletions of this document's old file and of its media no other published
 * document uses. Draft media never enters a plan unless this document references it.
 */
export async function prepare(db: D1Database, docId: string, input: PrepareInput, env: PublishEnv, now: number) {
  const existing = await db.prepare("SELECT * FROM publish_jobs WHERE id = ?").bind(input.publishId).first<JobRow>();
  if (existing) {
    if (existing.doc_id !== docId) throw new HttpError(409, "publish_id_taken", "This publish id belongs to another document.");
    return jobOut(existing, env);
  }
  const doc = await db
    .prepare("SELECT id, collection, slug, source, content_hash, version, title, published_revision_id, published_path, published_media FROM documents WHERE id = ?")
    .bind(docId)
    .first<DocRow>();
  if (!doc) throw new HttpError(404, "not_found", `No document "${docId}".`);
  if (doc.version !== input.baseVersion) throw new HttpError(409, "changed", "The document changed after you reviewed it. Review it again; nothing was published.", { version: doc.version });

  const newPath = repoPath(doc.collection, doc.slug);
  const oldPath = doc.published_revision_id ? (doc.published_path ?? newPath) : null;
  const writes: PlanWrite[] = [];
  const deletes: string[] = [];
  const expect: Plan["expect"] = [];
  let redirect: Plan["redirect"] = null;
  let mediaIds: string[] = [];
  const at = new Date(now).toISOString();
  const label = `${doc.collection}/${doc.slug}`;
  let message: string;

  if (input.kind === "publish") {
    const { raw, body } = splitFrontmatter(doc.source);
    if (raw === null) throw new HttpError(422, "not_publishable", "The document has no frontmatter (title, description…).");
    const fm = parseFrontmatter(raw);
    if (fm.errors.length) throw new HttpError(422, "not_publishable", `The frontmatter has errors: ${fm.errors[0]}`);
    if (doc.collection === "projects" ? fm.data.published === false : fm.data.draft === true) {
      throw new HttpError(422, "not_publishable", doc.collection === "projects" ? "The details say published: false, so the site would hide it. Turn that off to publish." : "The details say draft: true, so the site would hide it. Turn that off to publish.");
    }
    // The same validation the studio's publish checks run (REVIEW_SECURITY SEC-02/03/04): component
    // attributes, raw HTML the site would remove, frontmatter URL schemes, reserved page slugs.
    const oldSlug = oldPath ? oldPath.slice(oldPath.lastIndexOf("/") + 1, -3) : null;
    gate(doc.collection, doc.slug, doc.source, oldSlug);
    if (/!\[\s*\]\(\s*<?\/media\//.test(body)) throw new HttpError(422, "alt_missing", "An image from the media library has no alt text. Add it before publishing.");
    mediaIds = mediaRefs(body);
    if (mediaIds.length > MAX_MEDIA) throw new HttpError(422, "too_many_images", `A document can publish at most ${MAX_MEDIA} images at once.`);
    const media: MediaRow[] = [];
    for (const id of mediaIds) {
      const m = await db.prepare("SELECT * FROM media WHERE id = ?").bind(id).first<MediaRow>();
      if (!m) throw new HttpError(422, "media_missing", `The image /media/${id}/ is not in the media library.`);
      if (m.status !== "ready") throw new HttpError(422, "media_incomplete", `The image ${m.original_name} has not finished uploading.`);
      media.push(m);
    }
    writes.push({ path: newPath, gitSha: await gitBlobSha(doc.source), content: doc.source, bytes: new TextEncoder().encode(doc.source).byteLength, uploaded: true });
    for (const m of media) {
      for (const f of mediaFiles(m)) {
        if (!f.uploaded || !f.gitSha) throw new HttpError(422, "media_incomplete", `The image ${m.original_name} has not finished uploading.`);
        const known = await db.prepare("SELECT 1 FROM published_files WHERE git_sha = ? LIMIT 1").bind(f.gitSha).first();
        writes.push({ path: `public/media/${m.id}/${f.name}`, gitSha: f.gitSha, r2: `media/${m.id}/${f.name}`, bytes: f.bytes, uploaded: !!known });
      }
      const man = manifest(m);
      writes.push({ path: `public/media/${m.id}/media.json`, gitSha: await gitBlobSha(man), content: man, bytes: man.length, uploaded: true });
    }
    if (oldPath) {
      expect.push({ path: oldPath, sha: await expectedSha(db, doc, oldPath) });
      if (oldPath !== newPath) {
        deletes.push(oldPath);
        expect.push({ path: newPath, sha: null });
        const oldSlug = oldPath.slice(oldPath.lastIndexOf("/") + 1, -3);
        const from = urlPath(doc.collection, oldSlug);
        const to = urlPath(doc.collection, doc.slug);
        if (from && to && from !== to) redirect = { from, to };
      }
    } else {
      expect.push({ path: newPath, sha: null });
    }
    message = `${oldPath ? "Update" : "Publish"} ${label}: ${doc.title || doc.slug}`;
  } else {
    if (!oldPath) throw new HttpError(409, "not_published", "This document is not published.");
    deletes.push(oldPath);
    expect.push({ path: oldPath, sha: await expectedSha(db, doc, oldPath) });
    message = `Unpublish ${label}: ${doc.title || doc.slug}`;
  }

  // Media this document published before but no longer uses, and no other published document uses:
  // remove its files from the repository so it does not stay public by accident.
  const before = parseList(doc.published_media).filter((id) => !mediaIds.includes(id));
  const elsewhere = await mediaUsedElsewhere(db, doc.id, before);
  const dropMedia = before.filter((id) => !elsewhere.has(id));
  for (const p of await repoMediaPaths(db, dropMedia)) if (!deletes.includes(p)) deletes.push(p);

  const plan: Plan = {
    writes,
    deletes,
    expect,
    redirect,
    urlPath: input.kind === "publish" ? urlPath(doc.collection, doc.slug) : null,
    mediaIds,
    dropMedia,
    message: `${message}\n\nPublished from Survey Studio.\n\n${TRAILER}: ${input.publishId}`,
    attempted: false,
  };
  await db
    .prepare("INSERT INTO publish_jobs (id, doc_id, kind, base_version, content_hash, snapshot, path, plan, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?) ON CONFLICT (id) DO NOTHING")
    .bind(input.publishId, doc.id, input.kind, doc.version, input.kind === "publish" ? doc.content_hash : "", input.kind === "publish" ? doc.source : "", input.kind === "publish" ? newPath : oldPath!, JSON.stringify(plan), at, at)
    .run();
  return jobOut(await job(db, input.publishId), env);
}

function githubFailure(e: unknown, what: string): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof GitHubError) {
    if (e.status === 401 || e.status === 403) return new HttpError(502, "github_auth", `GitHub refused the studio's token (${e.status}: ${e.message}). Check GITHUB_TOKEN has Contents read and write on the repository. Nothing was published.`);
    if (e.status === 0) return new HttpError(502, "github_unreachable", `${e.message} Nothing was published.`);
    return new HttpError(502, "github_error", `GitHub failed while ${what} (${e.status}: ${e.message}). Nothing was published.`);
  }
  return new HttpError(500, "internal", `Publishing failed while ${what}. Nothing was published.`);
}

/** Upload the next batch of image blobs (R2 → GitHub). Changes nothing visible in the repository. */
export async function uploadBlobs(db: D1Database, bucket: R2Bucket, gh: GitHub, pid: string, env: PublishEnv, now: number) {
  const j = await job(db, pid);
  if (j.status === "recorded") return jobOut(j, env);
  const plan = JSON.parse(j.plan) as Plan;
  const pending = plan.writes.filter((w) => w.r2 && !w.uploaded);
  const batch: PlanWrite[] = [];
  let bytes = 0;
  for (const w of pending) {
    if (batch.length >= BLOB_BATCH || (batch.length && bytes + w.bytes > BLOB_BATCH_BYTES)) break;
    batch.push(w);
    bytes += w.bytes;
  }
  try {
    // A few at a time: Workers allow 6 simultaneous outbound connections.
    for (let i = 0; i < batch.length; i += 4) {
      await Promise.all(
        batch.slice(i, i + 4).map(async (w) => {
          const obj = await bucket.get(w.r2!);
          if (!obj) throw new HttpError(409, "media_missing", `${w.path} is missing from storage. Upload the image again.`);
          const data = new Uint8Array(await obj.arrayBuffer());
          const sha = await gh.createBlob(toBase64(data));
          if (sha !== w.gitSha) throw new HttpError(502, "blob_mismatch", `GitHub stored ${w.path} with an unexpected id. Nothing was published.`);
          w.uploaded = true;
        }),
      );
    }
  } catch (e) {
    await saveProgress(db, pid, plan, now);
    throw githubFailure(e, "uploading images");
  }
  await saveProgress(db, pid, plan, now);
  return jobOut(await job(db, pid), env);
}

async function saveProgress(db: D1Database, pid: string, plan: Plan, now: number, error: string | null = null) {
  await db.prepare("UPDATE publish_jobs SET plan = ?, error = ?, updated_at = ? WHERE id = ? AND status != 'recorded'").bind(JSON.stringify(plan), error, new Date(now).toISOString(), pid).run();
}

const hasTrailer = (message: string, pid: string) => message.split("\n").some((l) => l.trim() === `${TRAILER}: ${pid}`);

/** Apply this plan's redirect changes to the map; returns the new file text, or null if unchanged. */
export function updateRedirects(current: string | null, plan: Pick<Plan, "redirect" | "urlPath">): string | null {
  let map: Record<string, string> = {};
  if (current) {
    try {
      const v = JSON.parse(current);
      if (v && typeof v === "object" && !Array.isArray(v)) map = v;
    } catch {
      throw new HttpError(409, "redirects_invalid", `${REDIRECTS_PATH} in the repository is not valid JSON. Fix it in git; nothing was published.`);
    }
  }
  const before = JSON.stringify(map);
  const key = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
  if (plan.urlPath) delete map[key(plan.urlPath)]; // the page exists again: no redirect away from it
  if (plan.redirect) {
    const from = key(plan.redirect.from);
    for (const k of Object.keys(map)) if (map[k] === plan.redirect.from) map[k] = plan.redirect.to; // no chains
    map[from] = plan.redirect.to;
  }
  if (JSON.stringify(map) === before) return null;
  const sorted: Record<string, string> = {};
  for (const k of Object.keys(map).sort()) sorted[k] = map[k];
  return JSON.stringify(sorted, null, 2) + "\n";
}

/**
 * Commit and move the branch (fast-forward only), then record the publish. Safe to retry: if the
 * commit already landed (its trailer is on the branch), it is recorded instead of repeated.
 */
export async function commit(db: D1Database, gh: GitHub, pid: string, env: PublishEnv, now: number) {
  let j = await job(db, pid);
  if (j.status === "recorded") return { ...jobOut(j, env), ...(await result(db, j, env)) };
  if (j.status === "failed" || !(await db.prepare("SELECT 1 FROM documents WHERE id = ?").bind(j.doc_id).first())) {
    // The document was deleted in the studio (store.deleteDocument fails its unfinished jobs).
    throw new HttpError(409, "doc_deleted", "This document was deleted in the studio. Nothing was published.");
  }
  const plan = JSON.parse(j.plan) as Plan;
  // Defence in depth: the Markdown about to be committed passes the same gate again.
  for (const w of plan.writes) {
    const m = /^src\/content\/(notes|projects|workbench|pages)\/([a-z0-9-]+)\.md$/.exec(w.path);
    if (m && w.content !== undefined) gate(m[1] as Collection, m[2], w.content, null);
  }
  if (plan.writes.some((w) => w.r2 && !w.uploaded)) throw new HttpError(409, "blobs_pending", "Some images are not uploaded to GitHub yet. Continue the upload first.");
  let landed: string | null = null;
  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !landed; attempt++) {
      const head = await gh.headSha();
      const headCommit = await gh.getCommit(head);
      if (hasTrailer(headCommit.message, pid)) {
        landed = head;
        break;
      }
      if (plan.attempted && attempt === 1) {
        // An earlier attempt may have moved the branch before its answer was lost, and someone may
        // have pushed on top since. Look a little further back for our trailer.
        const recent = await gh.commitsTouching(j.path, 10);
        const ours = recent.find((c) => hasTrailer(c.message, pid));
        if (ours) {
          landed = ours.sha;
          break;
        }
      }
      // Files this commit overwrites or deletes must be what the studio last wrote there.
      for (const e of plan.expect) {
        const f = await gh.file(e.path, head);
        const now = f?.sha ?? null;
        const planned = plan.writes.find((w) => w.path === e.path)?.gitSha;
        if (now !== e.sha && !(now !== null && now === planned)) {
          throw new HttpError(
            409,
            "repo_conflict",
            e.sha === null
              ? `${e.path} already exists in the repository, and the studio did not write it. Rename the document or remove that file in git. Nothing was published.`
              : now === null
                ? `${e.path} was deleted in the repository since the studio last published it. Nothing was published; restore it in git or unpublish here.`
                : `${e.path} was changed in the repository since the studio last published it. Bring that change into the studio (or revert it in git) first. Nothing was published.`,
            { path: e.path },
          );
        }
      }
      const entries: TreeEntry[] = plan.writes.map((w) => (w.content !== undefined ? { path: w.path, mode: "100644", type: "blob", content: w.content } : { path: w.path, mode: "100644", type: "blob", sha: w.gitSha }));
      if (plan.redirect || plan.urlPath) {
        const cur = await gh.file(REDIRECTS_PATH, head);
        const next = updateRedirects(cur?.content ?? null, plan);
        if (next !== null) entries.push({ path: REDIRECTS_PATH, mode: "100644", type: "blob", content: next });
      }
      // Deleting a path that is not in the tree is an error on GitHub: only delete what is there.
      let deletes = plan.deletes;
      const mediaDeletes = deletes.filter((p) => p.startsWith("public/media/"));
      if (mediaDeletes.length) {
        const present = new Set<string>();
        for (const id of new Set(mediaDeletes.map((p) => p.split("/")[2]))) {
          const listing = await listDir(gh, `public/media/${id}`, head);
          for (const name of listing) present.add(`public/media/${id}/${name}`);
        }
        deletes = deletes.filter((p) => !p.startsWith("public/media/") || present.has(p));
      }
      for (const p of deletes) entries.push({ path: p, mode: "100644", type: "blob", sha: null });
      const tree = await gh.createTree(headCommit.tree.sha, entries);
      const c = await gh.createCommit(plan.message, tree, head);
      if (!plan.attempted) {
        plan.attempted = true;
        await saveProgress(db, pid, plan, now);
      }
      if (await gh.updateRef(c)) landed = c;
      // else: the branch moved between reading the head and updating it. Start again on the new head.
    }
  } catch (e) {
    const err = githubFailure(e, "committing");
    await saveProgress(db, pid, plan, now, err.message);
    throw err;
  }
  if (!landed) {
    await saveProgress(db, pid, plan, now, "The branch kept moving.");
    throw new HttpError(409, "branch_moving", `The ${gh.branch} branch kept changing while publishing (${MAX_ATTEMPTS} attempts). Nothing was published; try again in a moment.`);
  }
  await record(db, j, plan, landed, now);
  j = await job(db, pid);
  return { ...jobOut(j, env), ...(await result(db, j, env)) };
}

async function listDir(gh: GitHub, dir: string, ref: string): Promise<string[]> {
  try {
    const r = await gh.request<{ name: string; type: string }[] | { type: string }>("GET", `/contents/${dir}?ref=${ref}`);
    return Array.isArray(r) ? r.filter((x) => x.type === "file").map((x) => x.name) : [];
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return [];
    throw e;
  }
}

/** Record a landed commit in D1, in one transaction. Idempotent (guarded on the job's status). */
async function record(db: D1Database, j: JobRow, plan: Plan, sha: string, now: number) {
  const at = new Date(now).toISOString();
  const rid = newId("rev", now);
  const guard = "EXISTS (SELECT 1 FROM publish_jobs WHERE id = ?1 AND status != 'recorded')";
  const stmts: D1PreparedStatement[] = [];
  if (j.kind === "publish") {
    const cur = await db.prepare("SELECT words, head_revision_id FROM documents WHERE id = ?").bind(j.doc_id).first<{ words: number; head_revision_id: string }>();
    // Usual case: the draft is still exactly what was published. The publish snapshot becomes the head.
    stmts.push(
      db
        .prepare(
          `UPDATE documents SET version = version + 1, head_revision_id = ?2, last_save_id = NULL, published_revision_id = ?2, published_hash = content_hash, published_at = ?3, published_commit = ?4, published_path = ?5, published_media = ?6, updated_at = ?3 WHERE id = ?7 AND version = ?8 AND ${guard}`,
        )
        .bind(j.id, rid, at, sha, j.path, JSON.stringify(plan.mediaIds), j.doc_id, j.base_version),
      db
        .prepare(
          `INSERT INTO revisions (id, doc_id, version, kind, label, source, content_hash, words, parent_id, restored_from, client_id, window_start, created_at)
           SELECT ?2, ?3, d.version, 'publish', NULL, ?4, ?5, d.words, ?7, NULL, NULL, ?6, ?6 FROM documents d WHERE d.id = ?3 AND d.head_revision_id = ?2 AND ${guard}`,
        )
        .bind(j.id, rid, j.doc_id, j.snapshot, j.content_hash, at, cur?.head_revision_id ?? null),
      // The draft moved on while publishing (another tab saved): keep its head, add the publish
      // snapshot beside it and point the public copy at it. Status becomes "changed".
      db
        .prepare(
          `INSERT INTO revisions (id, doc_id, version, kind, label, source, content_hash, words, parent_id, restored_from, client_id, window_start, created_at)
           SELECT ?2, ?3, ?4, 'publish', 'Published while the draft changed', ?5, ?6, ?7, NULL, NULL, NULL, ?8, ?8 WHERE NOT EXISTS (SELECT 1 FROM revisions WHERE id = ?2) AND ${guard}`,
        )
        .bind(j.id, rid, j.doc_id, j.base_version, j.snapshot, j.content_hash, cur?.words ?? 0, at),
      db
        .prepare(`UPDATE documents SET published_revision_id = ?2, published_hash = ?3, published_at = ?4, published_commit = ?5, published_path = ?6, published_media = ?7 WHERE id = ?8 AND head_revision_id != ?2 AND ${guard}`)
        .bind(j.id, rid, j.content_hash, at, sha, j.path, JSON.stringify(plan.mediaIds), j.doc_id),
    );
  } else {
    stmts.push(
      db
        .prepare(`UPDATE documents SET published_revision_id = NULL, published_hash = NULL, published_at = NULL, published_commit = ?2, published_path = NULL, published_media = '[]', updated_at = ?3 WHERE id = ?4 AND ${guard}`)
        .bind(j.id, sha, at, j.doc_id),
    );
  }
  for (const w of plan.writes) {
    stmts.push(
      db
        .prepare(`INSERT INTO published_files (path, git_sha, doc_id, commit_sha, updated_at) SELECT ?2, ?3, ?4, ?5, ?6 WHERE ${guard} ON CONFLICT (path) DO UPDATE SET git_sha = excluded.git_sha, doc_id = excluded.doc_id, commit_sha = excluded.commit_sha, updated_at = excluded.updated_at`)
        .bind(j.id, w.path, w.gitSha, w.path.startsWith("public/media/") ? null : j.doc_id, sha, at),
    );
  }
  for (const p of plan.deletes) stmts.push(db.prepare(`DELETE FROM published_files WHERE path = ?2 AND ${guard}`).bind(j.id, p));
  stmts.push(
    db
      .prepare("UPDATE publish_jobs SET status = 'recorded', commit_sha = ?2, revision_id = ?3, error = NULL, updated_at = ?4 WHERE id = ?1 AND status != 'recorded'")
      .bind(j.id, sha, j.kind === "publish" ? rid : null, at),
  );
  await db.batch(stmts);
}

async function result(db: D1Database, j: JobRow, env: PublishEnv) {
  const d = await db.prepare("SELECT collection, slug, version, published_at, content_hash, published_hash FROM documents WHERE id = ?").bind(j.doc_id).first<{ collection: Collection; slug: string; version: number; published_at: string | null; content_hash: string; published_hash: string | null }>();
  const site = (env.PUBLIC_SITE_URL || "https://alanjones.dev").replace(/\/+$/, "");
  const slug = j.path.slice(j.path.lastIndexOf("/") + 1, -3);
  const collection = (Object.keys(DIRS) as Collection[]).find((c) => j.path.startsWith(DIRS[c] + "/")) ?? "notes";
  const path = collection === "workbench" ? `/workbench/#${slug}` : urlPath(collection, slug);
  return {
    url: `${site}${path ?? "/"}`,
    publishedAt: d?.published_at ?? null,
    version: d?.version ?? null,
    docStatus: !d ? null : d.published_hash === null ? "draft" : d.published_hash === d.content_hash ? "published" : "changed",
  };
}

/** Rebuild status: the newest GitHub Actions run for the publish commit (optional, best effort). */
export async function deployStatus(db: D1Database, gh: GitHub, pid: string, env: PublishEnv) {
  const j = await job(db, pid);
  if (j.status !== "recorded" || !j.commit_sha) return { ...jobOut(j, env), run: null };
  let run = null;
  try {
    run = await gh.runFor(j.commit_sha);
  } catch {
    run = null; // the token may lack Actions: read; the commit link still works
  }
  return { ...jobOut(j, env), run };
}
