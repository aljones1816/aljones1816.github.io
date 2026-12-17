/**
 * Publishing: the studio's database is where the public site's content lives. Publishing a
 * document records which revision is public (and which images it uses, and the redirect a rename
 * needs) in one D1 transaction, then starts the public site's deploy workflow on GitHub. That build
 * reads the published revisions, redirects and images straight from D1 and R2
 * (scripts/content.mjs at the repository root) and deploys the static site. The studio never
 * writes to the repository. Design: studio/docs/PUBLISHING.md.
 *
 *   POST /api/documents/:id/publish  {publishId, baseVersion, kind: "publish" | "unpublish"}
 *        Checks (publish only), records, starts a rebuild. Idempotent on publishId: a retry whose
 *        first answer was lost gets the same result and never records twice.
 *   GET  /api/publish/:pid/deploy    the rebuild's status (the newest deploy run since the publish)
 *   POST /api/rebuild                start a rebuild again (after one failed to start)
 *
 * A rebuild that cannot be started does not undo the publish: the result says so, and the next
 * publish or "Rebuild the site" picks the change up (every build reads the current state).
 */
import { HttpError } from "./http.ts";
import { GitHub, GitHubError, configured, type GitHubEnv } from "./github.ts";
import { parseFrontmatter, splitFrontmatter } from "../../packages/render/src/frontmatter.ts";
import { mediaRefs } from "../../packages/render/src/resolvers.ts";
import { publishErrors } from "../../packages/render/src/publishcheck.ts";
import { files as mediaFiles, type MediaRow } from "./media.ts";
import { newId } from "./derive.ts";
import { contentPath, redirectKey, urlPath, type Collection } from "./paths.ts";

export { urlPath, contentPath } from "./paths.ts";

/** Images one document may publish (the site build downloads each one's derivatives). */
export const MAX_MEDIA = 60;

export interface PublishEnv extends GitHubEnv {
  PUBLIC_SITE_URL?: string;
}

interface JobRow {
  id: string;
  doc_id: string;
  kind: "publish" | "unpublish";
  base_version: number;
  path: string;
  plan: string;
  status: "prepared" | "recorded" | "failed";
  revision_id: string | null;
  created_at: string;
}

/** What a recorded publish keeps about itself (publish_jobs.plan). */
interface JobInfo {
  redirect: { from: string; to: string } | null;
  mediaIds: string[];
  rebuild: Rebuild;
}

export interface Rebuild {
  /** A deploy run was requested from GitHub. */
  started: boolean;
  /** Why it was not, when it was not ("not_configured": local development, no token). */
  error: string | null;
}

interface DocRow {
  id: string;
  collection: Collection;
  slug: string;
  source: string;
  content_hash: string;
  version: number;
  title: string;
  head_revision_id: string;
  published_revision_id: string | null;
  published_path: string | null;
}

export interface PublishInput {
  publishId: string;
  baseVersion: number;
  kind: "publish" | "unpublish";
  clientId?: string | null;
}

/** Refuse a document the studio's publish checks would block (422, every error listed). */
function gate(collection: Collection, slug: string, source: string, publishedSlug: string | null) {
  const errors = publishErrors(collection, slug, source, { publishedSlug });
  if (errors.length) throw new HttpError(422, "not_publishable", `This document cannot be published: ${errors[0]}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ""}`, { errors: errors.slice(0, 20) });
}

/** The checks the site build would otherwise fail on, run before anything is recorded. */
async function check(db: D1Database, doc: DocRow, oldPath: string | null): Promise<string[]> {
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
  const mediaIds = mediaRefs(body);
  if (mediaIds.length > MAX_MEDIA) throw new HttpError(422, "too_many_images", `A document can publish at most ${MAX_MEDIA} images at once.`);
  for (const id of mediaIds) {
    const m = await db.prepare("SELECT * FROM media WHERE id = ?").bind(id).first<MediaRow>();
    if (!m) throw new HttpError(422, "media_missing", `The image /media/${id}/ is not in the media library.`);
    if (m.status !== "ready" || !mediaFiles(m).every((f) => f.uploaded)) throw new HttpError(422, "media_incomplete", `The image ${m.original_name} has not finished uploading.`);
  }
  return mediaIds;
}

/** Record a publish or unpublish, then start a rebuild. */
export async function publish(db: D1Database, docId: string, input: PublishInput, env: PublishEnv, gh: GitHub | null, now: number) {
  const existing = await db.prepare("SELECT * FROM publish_jobs WHERE id = ?").bind(input.publishId).first<JobRow>();
  if (existing) {
    if (existing.doc_id !== docId) throw new HttpError(409, "publish_id_taken", "This publish id belongs to another document.");
    if (existing.status === "recorded") return result(db, existing, env);
    throw new HttpError(409, "publish_id_taken", "This publish id was used by an earlier version of the studio. Try again.");
  }
  const doc = await db
    .prepare("SELECT id, collection, slug, source, content_hash, version, title, head_revision_id, published_revision_id, published_path FROM documents WHERE id = ?")
    .bind(docId)
    .first<DocRow>();
  if (!doc) throw new HttpError(404, "not_found", `No document "${docId}".`);
  if (doc.version !== input.baseVersion) throw new HttpError(409, "changed", `The document changed after you reviewed it. Review it again; nothing was ${input.kind === "publish" ? "published" : "unpublished"}.`, { version: doc.version });

  const at = new Date(now).toISOString();
  const newPath = contentPath(doc.collection, doc.slug);
  const oldPath = doc.published_revision_id ? (doc.published_path ?? newPath) : null;
  const applied = "EXISTS (SELECT 1 FROM documents WHERE id = ?1 AND head_revision_id = ?2)";
  const stmts: D1PreparedStatement[] = [];
  let info: Omit<JobInfo, "rebuild">;
  let rid: string | null = null;

  if (input.kind === "publish") {
    const mediaIds = await check(db, doc, oldPath);
    let redirect: JobInfo["redirect"] = null;
    if (oldPath && oldPath !== newPath) {
      const from = urlPath(doc.collection, oldPath.slice(oldPath.lastIndexOf("/") + 1, -3));
      const to = urlPath(doc.collection, doc.slug);
      if (from && to && from !== to) redirect = { from, to };
    }
    info = { redirect, mediaIds };
    rid = newId("rev", now);
    const version = doc.version + 1;
    stmts.push(
      // The publish snapshot becomes the head and the public copy, in one guarded update.
      db
        .prepare(
          "UPDATE documents SET version = ?3, head_revision_id = ?2, last_save_id = NULL, published_revision_id = ?2, published_hash = content_hash, published_at = ?4, published_commit = NULL, published_path = ?5, published_media = ?6, updated_at = ?4 WHERE id = ?1 AND version = ?7",
        )
        .bind(doc.id, rid, version, at, newPath, JSON.stringify(mediaIds), doc.version),
      db
        .prepare(
          `INSERT INTO revisions (id, doc_id, version, kind, label, source, content_hash, words, parent_id, restored_from, client_id, window_start, created_at)
           SELECT ?2, ?1, version, 'publish', NULL, source, content_hash, words, ?3, NULL, ?4, ?5, ?5 FROM documents WHERE id = ?1 AND head_revision_id = ?2`,
        )
        .bind(doc.id, rid, doc.head_revision_id, input.clientId ?? null, at),
    );
    // Redirects: none away from this page (it exists again); on a rename, old URL → new URL, and
    // anything that pointed at the old URL now points at the new one (no chains).
    const here = urlPath(doc.collection, doc.slug);
    if (here) stmts.push(db.prepare(`DELETE FROM redirects WHERE from_path = ?3 AND ${applied}`).bind(doc.id, rid, redirectKey(here)));
    if (redirect) {
      stmts.push(
        db.prepare(`UPDATE redirects SET to_path = ?4 WHERE to_path = ?3 AND ${applied}`).bind(doc.id, rid, redirect.from, redirect.to),
        db.prepare(`INSERT INTO redirects (from_path, to_path, created_at) SELECT ?3, ?4, ?5 WHERE ${applied} ON CONFLICT (from_path) DO UPDATE SET to_path = excluded.to_path`).bind(doc.id, rid, redirectKey(redirect.from), redirect.to, at),
      );
    }
  } else {
    if (!oldPath) throw new HttpError(409, "not_published", "This document is not published.");
    info = { redirect: null, mediaIds: [] };
    stmts.push(
      db
        .prepare("UPDATE documents SET published_revision_id = NULL, published_hash = NULL, published_at = NULL, published_commit = NULL, published_path = NULL, published_media = '[]', updated_at = ?2 WHERE id = ?1 AND version = ?3 AND published_revision_id IS NOT NULL")
        .bind(doc.id, at, doc.version),
    );
  }
  const guard = input.kind === "publish" ? applied : "EXISTS (SELECT 1 FROM documents WHERE id = ?1 AND published_revision_id IS NULL)";
  stmts.push(
    db
      .prepare(`INSERT INTO publish_jobs (id, doc_id, kind, base_version, content_hash, snapshot, path, plan, status, revision_id, created_at, updated_at) SELECT ?3, ?1, ?4, ?5, '', '', ?6, ?7, 'recorded', ?2, ?8, ?8 WHERE ${guard}`)
      .bind(doc.id, rid, input.publishId, input.kind, doc.version, input.kind === "publish" ? newPath : oldPath!, JSON.stringify({ ...info, rebuild: { started: false, error: "pending" } }), at),
  );
  const res = await db.batch(stmts);
  if (res[0].meta.changes !== 1) throw new HttpError(409, "changed", `The document changed while ${input.kind === "publish" ? "publishing" : "unpublishing"}. Review it again; nothing was changed.`);

  const rebuild = await startRebuild(env, gh);
  await db.prepare("UPDATE publish_jobs SET plan = ?, error = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify({ ...info, rebuild }), rebuild.error, at, input.publishId).run();
  return result(db, (await db.prepare("SELECT * FROM publish_jobs WHERE id = ?").bind(input.publishId).first<JobRow>())!, env);
}

/** Ask GitHub to run the site's deploy workflow. Never throws: a failure is reported, not fatal. */
export async function startRebuild(env: GitHubEnv, gh: GitHub | null): Promise<Rebuild> {
  if (!gh || !configured(env)) return { started: false, error: "not_configured" };
  try {
    await gh.dispatch();
    return { started: true, error: null };
  } catch (e) {
    if (e instanceof GitHubError) {
      if (e.status === 401 || e.status === 403 || e.status === 404) return { started: false, error: `GitHub refused to start the site rebuild (${e.status}: ${e.message}). Check that GITHUB_TOKEN has Actions: read and write on the repository.` };
      return { started: false, error: `GitHub could not start the site rebuild (${e.status ? `${e.status}: ` : ""}${e.message}).` };
    }
    return { started: false, error: "The site rebuild could not be started." };
  }
}

function info(j: JobRow): JobInfo {
  try {
    const p = JSON.parse(j.plan) as Partial<JobInfo>;
    return { redirect: p.redirect ?? null, mediaIds: p.mediaIds ?? [], rebuild: p.rebuild ?? { started: false, error: null } };
  } catch {
    return { redirect: null, mediaIds: [], rebuild: { started: false, error: null } };
  }
}

async function result(db: D1Database, j: JobRow, env: PublishEnv) {
  const d = await db.prepare("SELECT collection, slug, version, published_at, content_hash, published_hash FROM documents WHERE id = ?").bind(j.doc_id).first<{ collection: Collection; slug: string; version: number; published_at: string | null; content_hash: string; published_hash: string | null }>();
  const site = (env.PUBLIC_SITE_URL || "https://alanjones.dev").replace(/\/+$/, "");
  const slug = j.path.slice(j.path.lastIndexOf("/") + 1, -3);
  const collection = (["notes", "projects", "workbench", "pages"] as Collection[]).find((c) => j.path.startsWith(`src/content/${c}/`)) ?? "notes";
  const path = collection === "workbench" ? `/workbench/#${slug}` : urlPath(collection, slug);
  const i = info(j);
  return {
    publishId: j.id,
    docId: j.doc_id,
    kind: j.kind,
    status: j.status,
    revisionId: j.revision_id,
    url: `${site}${path ?? "/"}`,
    publishedAt: j.kind === "publish" ? (d?.published_at ?? j.created_at) : j.created_at,
    version: d?.version ?? null,
    docStatus: !d ? null : d.published_hash === null ? "draft" : d.published_hash === d.content_hash ? "published" : "changed",
    redirect: i.redirect,
    rebuild: i.rebuild,
  };
}

/** Rebuild status: the newest run of the deploy workflow started since the publish (best effort). */
export async function deployStatus(db: D1Database, gh: GitHub | null, pid: string, env: PublishEnv) {
  const j = await db.prepare("SELECT * FROM publish_jobs WHERE id = ?").bind(pid).first<JobRow>();
  if (!j) throw new HttpError(404, "not_found", `No publish "${pid}".`);
  let run = null;
  if (gh && info(j).rebuild.started) {
    try {
      run = await gh.runSince(j.created_at);
    } catch {
      run = null; // GitHub unreachable for a moment: the client asks again
    }
  }
  return { ...(await result(db, j, env)), run };
}
