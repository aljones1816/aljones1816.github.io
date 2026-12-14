/**
 * Media library API. Images are processed in the browser (app/src/media/pipeline.ts); the Worker
 * only checks, stores and serves bytes, so every request stays far inside 10 ms of CPU.
 *
 *   POST   /api/media                     register an image (idempotent on its content id)
 *   PUT    /api/media/:id/files/:name     upload one file: "orig" or a derivative ("1600.webp")
 *   GET    /api/media                     library list, with where each image is used
 *   GET    /api/media/:id                 one image
 *   PATCH  /api/media/:id                 alt text, caption, credit
 *   DELETE /api/media/:id[?force=1]       refused while published; warns while drafts use it
 *   GET    /api/media/:id/files/:name     the bytes, to the signed-in author only
 *
 * Storage: R2 (private bucket, binding MEDIA) holds `media/<id>/orig` and `media/<id>/<name>`.
 * Nothing in R2 is reachable without this Worker: there is no public bucket and no r2.dev URL.
 * Draft media is served with `Cache-Control: private` behind the same authentication as drafts,
 * under a URL that contains a random-looking content id (and is useless without a session anyway).
 *
 * Checks on upload: declared size and type, real type from magic bytes (SVG and other markup are
 * refused outright, not sanitized), derivative pixel size, and no EXIF/XMP/GPS/IPTC/comments in
 * anything that may become public.
 */
import { HttpError, readBounded } from "./http.ts";
import { hasPrivateMetadata, inspect, looksLikeMarkup, sniff, type ImageType } from "./imagemeta.ts";
import { gitBlobSha } from "./github.ts";
import * as v from "./validate.ts";

export const MAX_ORIGINAL_BYTES = 30 * 1024 * 1024;
export const MAX_DERIVATIVE_BYTES = 8 * 1024 * 1024;
export const MAX_DERIVATIVES = 6;
export const ORIGINAL_TYPES: ImageType[] = ["image/jpeg", "image/png", "image/webp", "image/avif", "image/heic", "image/gif"];
export const DERIVATIVE_TYPES = ["image/webp", "image/jpeg", "image/png"] as const;
const EXT: Record<string, string> = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" };
export const MEDIA_ID_RE = /^[a-f0-9]{16}$/;
const NAME_RE = /^(\d{2,4})\.(webp|jpg|png)$/;
const MAX_TEXT = 1000;

export interface MediaFile {
  name: string;
  width: number;
  height: number;
  type: (typeof DERIVATIVE_TYPES)[number];
  bytes: number;
  /** Git blob id, computed at upload so publishing can skip blobs GitHub already has. */
  gitSha: string | null;
  uploaded: boolean;
}

export interface MediaRow {
  id: string;
  original_name: string;
  original_type: string;
  original_bytes: number;
  width: number;
  height: number;
  alt: string;
  caption: string;
  credit: string;
  files: string;
  original_uploaded: number;
  status: "uploading" | "ready";
  created_at: string;
  updated_at: string;
}

export interface Usage {
  id: string;
  collection: string;
  slug: string;
  title: string;
  draft: boolean;
  published: boolean;
}

export const files = (m: Pick<MediaRow, "files">): MediaFile[] => {
  try {
    return JSON.parse(m.files) as MediaFile[];
  } catch {
    return [];
  }
};

export function mediaOut(m: MediaRow, usage: Usage[] = []) {
  const fs = files(m);
  const primary = [...fs].sort((a, b) => b.width - a.width).find((f) => f.width <= 1600) ?? fs[0];
  return {
    id: m.id,
    originalName: m.original_name,
    originalType: m.original_type,
    originalBytes: m.original_bytes,
    width: m.width,
    height: m.height,
    alt: m.alt,
    caption: m.caption,
    credit: m.credit,
    status: m.status,
    files: fs.map(({ gitSha: _g, ...f }) => f),
    /** The URL to write in Markdown (the public path once published). */
    markdownUrl: primary ? `/media/${m.id}/${primary.name}` : null,
    createdAt: m.created_at,
    updatedAt: m.updated_at,
    usage,
  };
}

const r2Key = (id: string, name: string) => `media/${id}/${name}`;

function text(v: unknown, field: string): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new HttpError(400, "invalid", `"${field}" must be a string.`, { field });
  const t = v.replace(/\r\n?/g, "\n").trim();
  if (t.length > MAX_TEXT) throw new HttpError(400, "invalid", `"${field}" can be at most ${MAX_TEXT} characters.`, { field });
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(t)) throw new HttpError(400, "invalid", `"${field}" contains control characters.`, { field });
  return t;
}
const int = (v: unknown, field: string, max: number) => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > max) throw new HttpError(400, "invalid", `"${field}" must be a whole number from 1 to ${max}.`, { field });
  return v;
};

async function row(db: D1Database, id: string): Promise<MediaRow> {
  const m = await db.prepare("SELECT * FROM media WHERE id = ?").bind(id).first<MediaRow>();
  if (!m) throw new HttpError(404, "not_found", `No image "${id}".`);
  return m;
}

/** Where each image is used: from the derived `media_ids` / `published_media` columns (no text scans). */
export async function usageMap(db: D1Database, only?: string): Promise<Map<string, Usage[]>> {
  const q = only
    ? db.prepare("SELECT id, collection, slug, title, media_ids, published_media FROM documents WHERE instr(media_ids, ?1) > 0 OR instr(published_media, ?1) > 0").bind(`"${only}"`)
    : db.prepare("SELECT id, collection, slug, title, media_ids, published_media FROM documents WHERE media_ids != '[]' OR published_media != '[]'");
  const { results } = await q.all<{ id: string; collection: string; slug: string; title: string; media_ids: string; published_media: string }>();
  const out = new Map<string, Usage[]>();
  const parse = (s: string): string[] => {
    try {
      return JSON.parse(s);
    } catch {
      return [];
    }
  };
  for (const d of results) {
    const draft = new Set(parse(d.media_ids));
    const pub = new Set(parse(d.published_media));
    for (const mid of new Set([...draft, ...pub])) {
      if (only && mid !== only) continue;
      const list = out.get(mid) ?? [];
      list.push({ id: d.id, collection: d.collection, slug: d.slug, title: d.title, draft: draft.has(mid), published: pub.has(mid) });
      out.set(mid, list);
    }
  }
  return out;
}

export async function listMedia(db: D1Database) {
  const [{ results }, usage] = await Promise.all([db.prepare("SELECT * FROM media ORDER BY created_at DESC, id LIMIT 2000").all<MediaRow>(), usageMap(db)]);
  return results.map((m) => mediaOut(m, usage.get(m.id) ?? []));
}

export async function getMedia(db: D1Database, id: string) {
  const m = await row(db, id);
  return mediaOut(m, (await usageMap(db, id)).get(id) ?? []);
}

/** Register an image. Idempotent: the same content id returns the existing record (dedupe). */
export async function createMedia(db: D1Database, b: Record<string, unknown>, now: number) {
  v.only(b, ["id", "originalName", "originalType", "originalBytes", "width", "height", "files", "alt", "caption", "credit"]);
  if (typeof b.id !== "string" || !MEDIA_ID_RE.test(b.id)) throw new HttpError(400, "invalid", '"id" must be 16 lowercase hex digits (the start of the SHA-256 of the original).', { field: "id" });
  const existing = await db.prepare("SELECT * FROM media WHERE id = ?").bind(b.id).first<MediaRow>();
  if (existing) return { created: false, media: mediaOut(existing, (await usageMap(db, b.id)).get(b.id) ?? []) };
  const originalType = b.originalType;
  if (typeof originalType !== "string" || !(ORIGINAL_TYPES as string[]).includes(originalType)) throw new HttpError(415, "unsupported_type", "Only JPEG, PNG, WebP, AVIF, HEIC and GIF images can be uploaded. SVG is not accepted.", { field: "originalType" });
  const originalBytes = int(b.originalBytes, "originalBytes", MAX_ORIGINAL_BYTES);
  const width = int(b.width, "width", 20000);
  const height = int(b.height, "height", 20000);
  if (!Array.isArray(b.files) || b.files.length < 1 || b.files.length > MAX_DERIVATIVES) throw new HttpError(400, "invalid", `"files" must list 1–${MAX_DERIVATIVES} derivatives.`, { field: "files" });
  const seen = new Set<string>();
  const fs: MediaFile[] = b.files.map((f: unknown, i: number) => {
    const o = f as Record<string, unknown>;
    if (!o || typeof o !== "object") throw new HttpError(400, "invalid", `files[${i}] must be an object.`, { field: "files" });
    const type = o.type as MediaFile["type"];
    if (!(DERIVATIVE_TYPES as readonly string[]).includes(type)) throw new HttpError(415, "unsupported_type", `files[${i}]: derivatives must be WebP, JPEG or PNG.`, { field: "files" });
    const w = int(o.width, `files[${i}].width`, 4000);
    const h = int(o.height, `files[${i}].height`, 20000);
    const name = `${w}.${EXT[type]}`;
    if (o.name !== name) throw new HttpError(400, "invalid", `files[${i}] must be named "${name}".`, { field: "files" });
    if (seen.has(name)) throw new HttpError(400, "invalid", `files[${i}] repeats "${name}".`, { field: "files" });
    seen.add(name);
    return { name, width: w, height: h, type, bytes: int(o.bytes, `files[${i}].bytes`, MAX_DERIVATIVE_BYTES), gitSha: null, uploaded: false };
  });
  if (new Set(fs.map((f) => f.type)).size !== 1) throw new HttpError(400, "invalid", "All derivatives of one image must share a format.", { field: "files" });
  const name = text(b.originalName, "originalName").slice(0, 200) || "image";
  const at = new Date(now).toISOString();
  await db
    .prepare("INSERT INTO media (id, original_name, original_type, original_bytes, width, height, alt, caption, credit, files, original_uploaded, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'uploading', ?, ?) ON CONFLICT (id) DO NOTHING")
    .bind(b.id, name, originalType, originalBytes, width, height, text(b.alt, "alt"), text(b.caption, "caption"), text(b.credit, "credit"), JSON.stringify(fs), at, at)
    .run();
  return { created: true, media: mediaOut(await row(db, b.id), []) };
}

/**
 * Store one file. The body is read with a running byte count (never more than the limit), checked,
 * then written to R2. A file that is already stored is not replaced (records are immutable once
 * ready), so a retried upload is harmless.
 */
export async function putFile(db: D1Database, bucket: R2Bucket, req: Request, id: string, name: string, now: number) {
  if (!MEDIA_ID_RE.test(id)) throw new HttpError(404, "not_found", `No image "${id}".`);
  const m = await row(db, id);
  const fs = files(m);
  const isOrig = name === "orig";
  const f = isOrig ? null : fs.find((x) => x.name === name);
  if (!isOrig && (!NAME_RE.test(name) || !f)) throw new HttpError(404, "not_found", `Image "${id}" has no file "${name}".`);
  const declaredType = isOrig ? m.original_type : f!.type;
  const declaredBytes = isOrig ? m.original_bytes : f!.bytes;
  const ct = (req.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (ct !== declaredType) throw new HttpError(415, "unsupported_type", `Send this file as ${declaredType}.`);
  const len = Number(req.headers.get("Content-Length") ?? "NaN");
  if (Number.isFinite(len) && len !== declaredBytes) throw new HttpError(400, "invalid", "The file size does not match what was registered.");
  if ((isOrig && m.original_uploaded) || (f && f.uploaded)) {
    await req.body?.cancel().catch(() => undefined);
    return { stored: false, media: mediaOut(m) };
  }
  const bytes = await readBounded(req, isOrig ? MAX_ORIGINAL_BYTES : MAX_DERIVATIVE_BYTES);
  if (bytes.byteLength !== declaredBytes) throw new HttpError(400, "invalid", "The file size does not match what was registered.");
  if (looksLikeMarkup(bytes)) throw new HttpError(415, "unsupported_type", "SVG and other markup files are not accepted.");
  const real = sniff(bytes);
  if (real !== declaredType) throw new HttpError(415, "unsupported_type", `The file's contents are ${real ?? "not an image"}, not ${declaredType}.`);
  let gitSha: string | null = null;
  if (f) {
    const r = inspect(bytes);
    // Strict walk (SEC-06): bytes after the image's end, or chunks off the allowlist, could hide EXIF/GPS.
    if (r.trailing) throw new HttpError(422, "metadata_present", "This derivative has data after the end of the image. Public images must be re-encoded without it.");
    if (r.unknown.length) throw new HttpError(422, "metadata_present", `This derivative contains blocks a public image may not carry (${r.unknown.slice(0, 5).join(", ")}). Re-encode it without them.`);
    if (r.malformed) throw new HttpError(422, "bad_image", "The image file is damaged.");
    if (r.width !== f.width || r.height !== f.height) throw new HttpError(422, "bad_image", `The image is ${r.width}×${r.height}, not the registered ${f.width}×${f.height}.`);
    // A public derivative must carry no metadata at all; the browser strips it, the server checks.
    if (hasPrivateMetadata(r)) throw new HttpError(422, "metadata_present", "This derivative still contains EXIF, XMP or other metadata. Public images must be re-encoded without it.");
    gitSha = await gitBlobSha(bytes);
  }
  await bucket.put(r2Key(id, name), bytes, { httpMetadata: { contentType: declaredType }, customMetadata: { kind: isOrig ? "original" : "derivative" } });
  // Mark it uploaded with one guarded statement, so two parallel uploads cannot lose each other's flag.
  const at = new Date(now).toISOString();
  if (isOrig) {
    await db.prepare("UPDATE media SET original_uploaded = 1, updated_at = ? WHERE id = ?").bind(at, id).run();
  } else {
    const idx = fs.findIndex((x) => x.name === name);
    await db
      .prepare(`UPDATE media SET files = json_set(files, '$[${idx}].uploaded', json('true'), '$[${idx}].gitSha', ?), updated_at = ? WHERE id = ?`)
      .bind(gitSha, at, id)
      .run();
  }
  await db
    .prepare("UPDATE media SET status = 'ready' WHERE id = ? AND original_uploaded = 1 AND NOT EXISTS (SELECT 1 FROM json_each(media.files) WHERE json_extract(value, '$.uploaded') IS NOT 1)")
    .bind(id)
    .run();
  return { stored: true, media: mediaOut(await row(db, id)) };
}

export async function patchMedia(db: D1Database, id: string, b: Record<string, unknown>, now: number) {
  v.only(b, ["alt", "caption", "credit"]);
  await row(db, id);
  const sets: string[] = [];
  const args: unknown[] = [];
  for (const k of ["alt", "caption", "credit"] as const) {
    if (b[k] === undefined) continue;
    sets.push(`${k} = ?`);
    args.push(text(b[k], k));
  }
  if (sets.length) await db.prepare(`UPDATE media SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).bind(...args, new Date(now).toISOString(), id).run();
  return getMedia(db, id);
}

/**
 * Delete an image and its files. Refused (409) while any published copy uses it: the public page
 * would break, and the derivatives in the repository are managed by publishing. While only drafts
 * use it, the first call answers 409 with the list and `force=1` confirms.
 */
export async function deleteMedia(db: D1Database, bucket: R2Bucket, id: string, force: boolean) {
  const m = await row(db, id);
  const usage = (await usageMap(db, id)).get(id) ?? [];
  const pub = await db.prepare("SELECT count(*) AS n FROM published_files WHERE path LIKE ?").bind(`public/media/${id}/%`).first<{ n: number }>();
  if (usage.some((u) => u.published) || (pub?.n ?? 0) > 0) {
    throw new HttpError(409, "media_published", "This image is on the public site. Remove it from the published documents (and publish them) before deleting it.", { usage });
  }
  if (usage.length && !force) throw new HttpError(409, "media_in_use", `This image is used in ${usage.length} draft${usage.length > 1 ? "s" : ""}. Delete it anyway?`, { usage });
  const keys = ["orig", ...files(m).map((f) => f.name)].map((n) => r2Key(id, n));
  await bucket.delete(keys);
  await db.prepare("DELETE FROM media WHERE id = ?").bind(id).run();
  return { deleted: true, id, usage };
}

/** Serve one file to the signed-in author. Private caching only; never sniffed, never framed. */
export async function serveFile(db: D1Database, bucket: R2Bucket, req: Request, id: string, name: string): Promise<Response> {
  if (!MEDIA_ID_RE.test(id) || !(name === "orig" || NAME_RE.test(name))) throw new HttpError(404, "not_found", "Not found.");
  const m = await row(db, id);
  const type = name === "orig" ? m.original_type : files(m).find((f) => f.name === name)?.type;
  if (!type) throw new HttpError(404, "not_found", "Not found.");
  const obj = await bucket.get(r2Key(id, name), { onlyIf: req.headers });
  if (!obj) throw new HttpError(404, "not_found", "That file has not been uploaded.");
  const headers: Record<string, string> = {
    "Content-Type": type, // from the record, never from the object or the request
    "Cache-Control": "private, max-age=86400",
    ETag: obj.httpEtag,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "Content-Disposition": name === "orig" ? `attachment; filename="original-${id}.${type.split("/")[1]}"` : "inline",
  };
  if (!("body" in obj) || !obj.body) return new Response(null, { status: 304, headers });
  return new Response(obj.body, { headers: { ...headers, "Content-Length": String(obj.size) } });
}

