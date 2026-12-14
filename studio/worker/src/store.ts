/**
 * D1 data access: documents (one row per document, holding the working draft) and revisions
 * (immutable full snapshots). All writes that must be atomic go through `db.batch`, which D1 runs
 * as one transaction; every statement after the guarded UPDATE is conditioned on that UPDATE
 * having happened (`head_revision_id = <fresh id>`), so a lost optimistic-concurrency race writes
 * nothing at all.
 *
 * Retention (why snapshots, and why this never deletes anything that matters): see
 * studio/docs/PERSISTENCE.md. In short:
 *   - each save writes one snapshot; autosaves from the same editor tab within COALESCE_MS replace
 *     the previous autosave snapshot (insert new, delete old), so continuous typing leaves one
 *     snapshot per ten-minute window, holding the last text of that window;
 *   - autosaves older than THIN_AFTER_MS are thinned to the last one per UTC day;
 *   - checkpoints, publishes, restores, imports, creates, the head and the published revision are
 *     never deleted.
 */
import { HttpError } from "./http.ts";
import { derive, newId, sha256 } from "./derive.ts";
import type { Collection } from "./validate.ts";

export const COALESCE_MS = 10 * 60_000;
export const THIN_AFTER_MS = 7 * 24 * 60 * 60_000;

export type Kind = "create" | "autosave" | "checkpoint" | "restore" | "publish" | "import";
export type Status = "draft" | "published" | "changed";

const REASON: Record<Kind, string> = { create: "created", autosave: "autosave", checkpoint: "checkpoint", restore: "restored", publish: "published", import: "imported" };

export interface DocRow {
  id: string;
  collection: Collection;
  slug: string;
  source?: string;
  content_hash: string;
  version: number;
  head_revision_id: string;
  last_save_id: string | null;
  title: string;
  description: string;
  tags: string;
  words: number;
  published_revision_id: string | null;
  published_hash: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface RevRow {
  id: string;
  doc_id: string;
  version: number;
  kind: Kind;
  label: string | null;
  source?: string;
  content_hash: string;
  words: number;
  parent_id: string | null;
  restored_from: string | null;
  client_id: string | null;
  window_start: string;
  created_at: string;
}

export const statusOf = (d: Pick<DocRow, "content_hash" | "published_hash">): Status => (d.published_hash === null ? "draft" : d.published_hash === d.content_hash ? "published" : "changed");

export function summary(d: DocRow) {
  return {
    id: d.id,
    collection: d.collection,
    slug: d.slug,
    title: d.title,
    description: d.description,
    status: statusOf(d),
    tags: safeTags(d.tags),
    words: d.words,
    createdAt: d.created_at,
    updatedAt: d.updated_at,
    publishedAt: d.published_at,
  };
}

export function revisionOut(r: RevRow) {
  return {
    id: r.id,
    docId: r.doc_id,
    version: r.version,
    createdAt: r.created_at,
    kind: r.kind,
    reason: REASON[r.kind],
    note: r.label ?? undefined,
    words: r.words,
    hash: r.content_hash,
    parentId: r.parent_id,
    restoredFrom: r.restored_from,
    ...(r.source !== undefined ? { source: r.source } : {}),
  };
}

function safeTags(t: string): string[] {
  try {
    const v = JSON.parse(t);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

const DOC_META = "id, collection, slug, content_hash, version, head_revision_id, last_save_id, title, description, tags, words, published_revision_id, published_hash, published_at, created_at, updated_at";
const REV_META = "id, doc_id, version, kind, label, content_hash, words, parent_id, restored_from, client_id, window_start, created_at";

// ---------------------------------------------------------------- reads

export interface ListQuery {
  collection?: Collection;
  status?: Status;
  search?: string;
  sort?: "updated" | "created" | "published" | "title";
}

export async function listDocuments(db: D1Database, q: ListQuery) {
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.collection) {
    where.push("collection = ?");
    args.push(q.collection);
  }
  if (q.status === "draft") where.push("published_hash IS NULL");
  else if (q.status === "published") where.push("published_hash = content_hash");
  else if (q.status === "changed") where.push("published_hash IS NOT NULL AND published_hash != content_hash");
  // Plain substring search (no FTS5, which `d1 export` cannot round-trip). One person's library
  // is small; instr() over lower() avoids LIKE-escaping pitfalls.
  for (const term of (q.search ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8)) {
    where.push("instr(lower(title || ' ' || description || ' ' || slug || ' ' || tags || ' ' || source), ?) > 0");
    args.push(term);
  }
  const order = q.sort === "title" ? "title COLLATE NOCASE ASC" : q.sort === "created" ? "created_at DESC" : q.sort === "published" ? "published_at IS NULL, published_at DESC" : "updated_at DESC";
  const sql = `SELECT ${DOC_META} FROM documents${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order}, id LIMIT 2000`;
  const { results } = await db.prepare(sql).bind(...args).all<DocRow>();
  return results.map(summary);
}

async function docRow(db: D1Database, id: string, withSource = false): Promise<DocRow> {
  const row = await db.prepare(`SELECT ${DOC_META}${withSource ? ", source" : ""} FROM documents WHERE id = ?`).bind(id).first<DocRow>();
  if (!row) throw new HttpError(404, "not_found", `No document "${id}".`);
  return row;
}

export async function getDocument(db: D1Database, id: string) {
  const [docRes, pubRes] = await db.batch([
    db.prepare(`SELECT ${DOC_META}, source FROM documents WHERE id = ?`).bind(id),
    db.prepare("SELECT r.source FROM revisions r JOIN documents d ON d.published_revision_id = r.id WHERE d.id = ?").bind(id),
  ]);
  const d = (docRes.results as DocRow[])[0];
  if (!d) throw new HttpError(404, "not_found", `No document "${id}".`);
  const pub = (pubRes.results as { source: string }[])[0];
  return {
    ...summary(d),
    source: d.source!,
    version: d.version,
    publishedSource: pub ? pub.source : null,
    hash: d.content_hash,
    headSaveId: d.last_save_id,
  };
}

export async function listRevisions(db: D1Database, id: string) {
  await docRow(db, id);
  const { results } = await db.prepare(`SELECT ${REV_META} FROM revisions WHERE doc_id = ? ORDER BY version DESC, created_at DESC LIMIT 1000`).bind(id).all<RevRow>();
  return results.map(revisionOut);
}

export async function getRevision(db: D1Database, id: string, rid: string) {
  const r = await db.prepare(`SELECT ${REV_META}, source FROM revisions WHERE id = ? AND doc_id = ?`).bind(rid, id).first<RevRow>();
  if (!r) throw new HttpError(404, "not_found", `No revision "${rid}" for document "${id}".`);
  return revisionOut(r);
}

// ---------------------------------------------------------------- writes

export interface CreateInput {
  id: string;
  collection: Collection;
  slug?: string | null;
  source?: string | null;
  kind?: "create" | "import";
  /** For kind "import": the imported source is also the public copy. */
  published?: boolean;
  clientId?: string | null;
}

export function blankSource(collection: Collection, today: string): string {
  const fm =
    collection === "notes"
      ? `title: ""\ndescription: ""\ndate: ${today}\ntags: []`
      : collection === "workbench"
        ? `title: ""\ndescription: ""\ndate: ${today}\nstatus: "idea"\ntags: []`
        : collection === "projects"
          ? `title: ""\ndescription: ""\ncategory: ""\nstatus: "active"`
          : `title: ""\ndescription: ""`;
  return `---\n${fm}\n---\n\n`;
}

/**
 * Create a document (idempotent on the client-chosen id: a retried create returns the document it
 * already made). A missing slug becomes the first free `untitled[-n]`.
 */
export async function createDocument(db: D1Database, input: CreateInput, now = Date.now()) {
  const existing = await db.prepare("SELECT collection FROM documents WHERE id = ?").bind(input.id).first<{ collection: string }>();
  if (existing) {
    if (existing.collection !== input.collection) throw new HttpError(409, "id_taken", `Document id "${input.id}" is already used.`);
    return getDocument(db, input.id);
  }
  const at = new Date(now).toISOString();
  const source = input.source ?? blankSource(input.collection, at.slice(0, 10));
  let slug = input.slug ?? null;
  if (slug) {
    const taken = await db.prepare("SELECT 1 FROM documents WHERE collection = ? AND slug = ?").bind(input.collection, slug).first();
    if (taken) throw new HttpError(422, "slug_taken", `Slug "${slug}" is already used in ${input.collection}.`, { field: "slug" });
  } else {
    const { results } = await db.prepare("SELECT slug FROM documents WHERE collection = ? AND (slug = 'untitled' OR slug LIKE 'untitled-%')").bind(input.collection).all<{ slug: string }>();
    const used = new Set(results.map((r) => r.slug));
    slug = "untitled";
    for (let i = 2; used.has(slug); i++) slug = `untitled-${i}`;
  }
  const kind = input.kind ?? "create";
  const hash = await sha256(source);
  const d = derive(source);
  const rid = newId("rev", now);
  const pub = kind === "import" && input.published;
  try {
    await db.batch([
      db
        .prepare(
          "INSERT INTO documents (id, collection, slug, source, content_hash, version, head_revision_id, last_save_id, title, description, tags, words, published_revision_id, published_hash, published_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(input.id, input.collection, slug, source, hash, rid, d.title, d.description, JSON.stringify(d.tags), d.words, pub ? rid : null, pub ? hash : null, pub ? at : null, at, at),
      db
        .prepare("INSERT INTO revisions (id, doc_id, version, kind, label, source, content_hash, words, parent_id, restored_from, client_id, window_start, created_at) VALUES (?, ?, 1, ?, NULL, ?, ?, ?, NULL, NULL, ?, ?, ?)")
        .bind(rid, input.id, kind, source, hash, d.words, input.clientId ?? null, at, at),
    ]);
  } catch (e) {
    if (/UNIQUE/i.test(String((e as Error).message))) throw new HttpError(422, "slug_taken", `Slug "${slug}" is already used in ${input.collection}.`, { field: "slug" });
    throw e;
  }
  return getDocument(db, input.id);
}

export interface SaveInput {
  source: string;
  baseVersion: number;
  saveId: string | null;
  clientId: string | null;
  checkpoint: boolean;
  label: string | null;
  slug: string | null;
}

export interface SaveOutput {
  version: number;
  savedAt: string;
  status: Status;
  revisionId: string;
  hash: string;
  /** True when this answered a retry of a save that had already been applied. */
  replayed?: boolean;
  /** True when nothing changed, so nothing was written. */
  unchanged?: boolean;
}

interface HeadRow extends DocRow {
  h_kind: Kind;
  h_label: string | null;
  h_client: string | null;
  h_window: string;
  h_parent: string | null;
}

async function headRow(db: D1Database, id: string): Promise<HeadRow> {
  const row = await db
    .prepare(`SELECT ${DOC_META.split(", ").map((c) => "d." + c).join(", ")}, r.kind AS h_kind, r.label AS h_label, r.client_id AS h_client, r.window_start AS h_window, r.parent_id AS h_parent FROM documents d LEFT JOIN revisions r ON r.id = d.head_revision_id WHERE d.id = ?`)
    .bind(id)
    .first<HeadRow>();
  if (!row) throw new HttpError(404, "not_found", `No document "${id}".`);
  return row;
}

async function conflict(db: D1Database, id: string): Promise<HttpError> {
  const cur = await docRow(db, id, true);
  return new HttpError(409, "conflict", "The document changed since this copy was loaded.", {
    current: { version: cur.version, savedAt: cur.updated_at, source: cur.source, saveId: cur.last_save_id, hash: cur.content_hash },
  });
}

/**
 * Optimistic-concurrency save. Order of checks:
 *   1. replay: the same save id already produced the current version → answer as if new;
 *   2. stale base → 409 with the server's current copy (never an overwrite);
 *   3. identical content, no checkpoint or rename → nothing to write;
 *   4. otherwise one atomic batch: guarded UPDATE, snapshot INSERT, optional coalesce/thin DELETEs.
 */
export async function saveDraft(db: D1Database, id: string, input: SaveInput, now = Date.now(), kind: "autosave" | "checkpoint" | "restore" = input.checkpoint ? "checkpoint" : "autosave", restoredFrom: string | null = null): Promise<SaveOutput> {
  const doc = await headRow(db, id);
  const hash = await sha256(input.source);
  if (input.saveId && doc.last_save_id === input.saveId) {
    if (doc.content_hash !== hash) throw new HttpError(422, "save_id_reused", "This save id was already used for different content.");
    return { version: doc.version, savedAt: doc.updated_at, status: statusOf(doc), revisionId: doc.head_revision_id, hash, replayed: true };
  }
  if (doc.version !== input.baseVersion) throw await conflict(db, id);
  const slug = input.slug ?? doc.slug;
  if (kind === "autosave" && hash === doc.content_hash && slug === doc.slug) {
    return { version: doc.version, savedAt: doc.updated_at, status: statusOf(doc), revisionId: doc.head_revision_id, hash, unchanged: true };
  }
  if (slug !== doc.slug) {
    const taken = await db.prepare("SELECT 1 FROM documents WHERE collection = ? AND slug = ? AND id != ?").bind(doc.collection, slug, id).first();
    if (taken) throw new HttpError(422, "slug_taken", `Slug "${slug}" is already used in ${doc.collection}.`, { field: "slug" });
  }

  const at = new Date(now).toISOString();
  const version = doc.version + 1;
  const rid = newId("rev", now);
  const d = derive(input.source);
  const coalesce =
    kind === "autosave" &&
    doc.h_kind === "autosave" &&
    doc.h_label === null &&
    !!input.clientId &&
    doc.h_client === input.clientId &&
    doc.head_revision_id !== doc.published_revision_id &&
    now - Date.parse(doc.h_window) < COALESCE_MS &&
    now >= Date.parse(doc.h_window);
  const windowStart = coalesce ? doc.h_window : at;
  const parent = coalesce ? doc.h_parent : doc.head_revision_id;
  const applied = "EXISTS (SELECT 1 FROM documents WHERE id = ?1 AND head_revision_id = ?2)";

  const stmts: D1PreparedStatement[] = [
    db
      .prepare("UPDATE documents SET source = ?, content_hash = ?, version = ?, head_revision_id = ?, last_save_id = ?, title = ?, description = ?, tags = ?, words = ?, slug = ?, updated_at = ? WHERE id = ? AND version = ?")
      .bind(input.source, hash, version, rid, input.saveId, d.title, d.description, JSON.stringify(d.tags), d.words, slug, at, id, input.baseVersion),
    db
      .prepare(
        `INSERT INTO revisions (id, doc_id, version, kind, label, source, content_hash, words, parent_id, restored_from, client_id, window_start, created_at) SELECT ?2, ?1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13 WHERE ${applied}`,
      )
      .bind(id, rid, version, kind, input.label, input.source, hash, d.words, parent, restoredFrom, input.clientId, windowStart, at),
  ];
  if (coalesce) {
    // Replace the previous autosave of this window. Guards repeat every invariant in SQL.
    stmts.push(
      db
        .prepare(
          `DELETE FROM revisions WHERE id = ?3 AND doc_id = ?1 AND kind = 'autosave' AND label IS NULL AND ${applied} AND NOT EXISTS (SELECT 1 FROM documents WHERE id = ?1 AND (published_revision_id = ?3 OR head_revision_id = ?3))`,
        )
        .bind(id, rid, doc.head_revision_id),
    );
  } else {
    // A new window started (at most once per ten minutes of writing): thin old autosaves to the
    // last one per UTC day.
    stmts.push(
      db
        .prepare(
          `DELETE FROM revisions WHERE doc_id = ?1 AND kind = 'autosave' AND label IS NULL AND created_at < ?3 AND ${applied}
             AND id NOT IN (SELECT head_revision_id FROM documents WHERE id = ?1)
             AND id NOT IN (SELECT published_revision_id FROM documents WHERE id = ?1 AND published_revision_id IS NOT NULL)
             AND EXISTS (SELECT 1 FROM revisions later WHERE later.doc_id = ?1 AND later.kind = 'autosave' AND later.created_at > revisions.created_at AND substr(later.created_at, 1, 10) = substr(revisions.created_at, 1, 10))`,
        )
        .bind(id, rid, new Date(now - THIN_AFTER_MS).toISOString()),
    );
  }

  let res: D1Result[];
  try {
    res = await db.batch(stmts);
  } catch (e) {
    if (/UNIQUE/i.test(String((e as Error).message))) throw new HttpError(422, "slug_taken", `Slug "${slug}" is already used in ${doc.collection}.`, { field: "slug" });
    throw e;
  }
  if (res[0].meta.changes !== 1) {
    // Lost a race between our read and the batch: someone else saved first.
    const again = await headRow(db, id);
    if (input.saveId && again.last_save_id === input.saveId && again.content_hash === hash) {
      return { version: again.version, savedAt: again.updated_at, status: statusOf(again), revisionId: again.head_revision_id, hash, replayed: true };
    }
    throw await conflict(db, id);
  }
  return { version, savedAt: at, status: statusOf({ content_hash: hash, published_hash: doc.published_hash }), revisionId: rid, hash };
}

/** Restore = a new revision (kind "restore") whose content is an old revision's. History is untouched. */
export async function restoreRevision(db: D1Database, id: string, rid: string, input: { baseVersion: number; saveId: string | null; clientId: string | null }, now = Date.now()) {
  const rev = await db.prepare("SELECT version, source FROM revisions WHERE id = ? AND doc_id = ?").bind(rid, id).first<{ version: number; source: string }>();
  if (!rev) throw new HttpError(404, "not_found", `No revision "${rid}" for document "${id}".`);
  const at = new Date(now);
  const label = `Restored from version ${rev.version}`;
  await saveDraft(db, id, { source: rev.source, baseVersion: input.baseVersion, saveId: input.saveId, clientId: input.clientId, checkpoint: true, label, slug: null }, at.getTime(), "restore", rid);
  return getDocument(db, id);
}

/**
 * Phase C publish: records an immutable "publish" revision of the current draft and points the
 * document's public copy at it. Phase E adds the GitHub commit before this is recorded.
 */
export async function publish(db: D1Database, id: string, baseVersion: number, clientId: string | null, now = Date.now()) {
  const doc = await headRow(db, id);
  if (doc.version !== baseVersion) throw await conflict(db, id);
  const full = await docRow(db, id, true);
  const at = new Date(now).toISOString();
  const rid = newId("rev", now);
  const version = doc.version + 1;
  const res = await db.batch([
    db
      .prepare("UPDATE documents SET version = ?, head_revision_id = ?, last_save_id = NULL, published_revision_id = ?, published_hash = content_hash, published_at = ?, updated_at = ? WHERE id = ? AND version = ?")
      .bind(version, rid, rid, at, at, id, baseVersion),
    db
      .prepare(
        "INSERT INTO revisions (id, doc_id, version, kind, label, source, content_hash, words, parent_id, restored_from, client_id, window_start, created_at) SELECT ?2, ?1, ?3, 'publish', NULL, source, content_hash, words, ?4, NULL, ?5, ?6, ?6 FROM documents WHERE id = ?1 AND head_revision_id = ?2",
      )
      .bind(id, rid, version, doc.head_revision_id, clientId, at),
  ]);
  if (res[0].meta.changes !== 1) throw await conflict(db, id);
  return { version, publishedAt: at, revisionId: rid, hash: full.content_hash, slug: full.slug, collection: full.collection };
}

// ---------------------------------------------------------------- export

export async function exportAll(db: D1Database, withRevisions: boolean) {
  const docs = await db.prepare(`SELECT ${DOC_META}, source FROM documents ORDER BY collection, slug`).all<DocRow>();
  const pubs = await db.prepare("SELECT d.id AS doc_id, r.source FROM documents d JOIN revisions r ON r.id = d.published_revision_id").all<{ doc_id: string; source: string }>();
  const pubBy = new Map(pubs.results.map((p) => [p.doc_id, p.source]));
  const revisions = withRevisions ? (await db.prepare(`SELECT ${REV_META}, source FROM revisions ORDER BY doc_id, version`).all<RevRow>()).results.map(revisionOut) : undefined;
  return {
    format: "survey-studio-export",
    formatVersion: 1,
    documents: docs.results.map((d) => ({ ...summary(d), version: d.version, hash: d.content_hash, source: d.source!, publishedSource: pubBy.get(d.id) ?? null })),
    ...(revisions ? { revisions } : {}),
  };
}
