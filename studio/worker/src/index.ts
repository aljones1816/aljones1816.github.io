/**
 * Survey Studio API Worker.
 *
 *   GET    /api/health                                   liveness (still authenticated)
 *   GET    /api/documents?collection&status&search&sort  library summaries
 *   POST   /api/documents                                create (idempotent on client id)
 *   GET    /api/documents/:id                            one document with its source
 *   DELETE /api/documents/:id?version=N                  delete an unpublished document and its history
 *   PUT    /api/documents/:id/draft                      save (optimistic concurrency, idempotent)
 *   GET    /api/documents/:id/revisions                  revision list (no sources)
 *   GET    /api/documents/:id/revisions/:rid             one revision with its source
 *   POST   /api/documents/:id/revisions/:rid/restore     restore as a new revision
 *   POST   /api/documents/:id/publish                    Phase C record-only publish (local dev without GitHub)
 *   POST   /api/documents/:id/publish/prepare            freeze a publish (or unpublish) plan   ┐
 *   GET    /api/publish/:pid                             its state (resume after a lost answer)  │ src/publish.ts
 *   POST   /api/publish/:pid/blobs                       upload the next batch of image blobs    │ PUBLISHING.md
 *   POST   /api/publish/:pid/commit                      one commit, fast-forward only; record   │
 *   GET    /api/publish/:pid/deploy                      rebuild status (GitHub Actions)        ┘
 *   POST   /api/media, PUT /api/media/:id/files/:name, GET/PATCH/DELETE /api/media[/:id],
 *   GET    /api/media/:id/files/:name                    media library (src/media.ts)
 *   GET    /api/export?format=json|markdown&revisions=1  everything, for backups
 *
 * Every request that reaches the Worker, whatever its path, is behind `authenticate` (fail-closed;
 * src/auth.ts). Cross-site requests are refused, every write needs a same-origin `Origin` and, when it
 * has a body, JSON or an upload content type; publishing and uploads are rate-limited per isolate
 * (src/limits.ts). Every response carries the security headers in src/headers.ts. Handlers do little CPU work: hashing and a frontmatter read per save; rendering is
 * client-side.
 */
import { authenticate, crossSite, sameOrigin, type AccessVerifier, type AuthEnv, type Identity } from "./auth.ts";
import { withSecurityHeaders } from "./headers.ts";
import { RateLimiter, bucketFor } from "./limits.ts";
import { HttpError, errorResponse, json, raw, readJson } from "./http.ts";
import { Router } from "./router.ts";
import * as store from "./store.ts";
import * as v from "./validate.ts";
import { tar } from "./tar.ts";
import * as media from "./media.ts";
import * as pub from "./publish.ts";
import { GitHub, configured as githubConfigured, type GitHubEnv } from "./github.ts";

export interface Env extends AuthEnv, GitHubEnv {
  DB: D1Database;
  /** Private media bucket (originals and derivatives). */
  MEDIA: R2Bucket;
  PUBLIC_SITE_URL?: string;
}

interface Ctx {
  env: Env;
  user: Identity;
  now: number;
  url: URL;
  /** fetch used for GitHub (tests inject one to count or break requests). */
  fetch?: typeof fetch;
}

const pid = (x: unknown) => v.id(x, "publishId");
const gh = (c: Ctx) => new GitHub(c.env, c.fetch);

const router = new Router<Ctx>()
  .on("GET", "/api/health", () => json({ ok: true }))
  .on("GET", "/api/documents", async (_req, _p, { env, url }) => {
    const q = url.searchParams;
    const status = q.get("status");
    const sort = q.get("sort");
    if (status && !["draft", "published", "changed"].includes(status)) throw new HttpError(400, "invalid", `Unknown status "${status}".`, { field: "status" });
    if (sort && !["updated", "created", "published", "title"].includes(sort)) throw new HttpError(400, "invalid", `Unknown sort "${sort}".`, { field: "sort" });
    const search = q.get("search") ?? undefined;
    if (search && search.length > 200) throw new HttpError(400, "invalid", "Search text is too long.", { field: "search" });
    const list = await store.listDocuments(env.DB, {
      collection: q.get("collection") ? v.collection(q.get("collection")) : undefined,
      status: (status ?? undefined) as store.Status | undefined,
      sort: (sort ?? undefined) as store.ListQuery["sort"],
      search,
    });
    return json(list.items, 200, { "X-Studio-Total": String(list.total) });
  })
  .on("POST", "/api/documents", async (req, _p, { env, now }) => {
    const b = await readJson(req);
    v.only(b, ["id", "collection", "slug", "source", "clientId"]);
    const doc = await store.createDocument(
      env.DB,
      { id: v.id(b.id, "id"), collection: v.collection(b.collection), slug: b.slug === undefined || b.slug === null ? null : v.slug(b.slug), source: b.source === undefined || b.source === null ? null : v.source(b.source), clientId: v.optionalId(b.clientId, "clientId") },
      now,
    );
    return json(doc, 201);
  })
  .on("GET", "/api/documents/:id", async (_req, p, { env }) => json(await store.getDocument(env.DB, v.id(p.id, "id"))))
  .on("DELETE", "/api/documents/:id", async (_req, p, { env, url, now }) => {
    const version = url.searchParams.get("version");
    if (version === null || !/^\d{1,15}$/.test(version)) throw new HttpError(400, "invalid", '"version" must be the version being deleted.', { field: "version" });
    return json(await store.deleteDocument(env.DB, v.id(p.id, "id"), v.version(Number(version)), now));
  })
  .on("PUT", "/api/documents/:id/draft", async (req, p, { env, now }) => {
    const id = v.id(p.id, "id");
    const b = await readJson(req);
    v.only(b, ["source", "baseVersion", "saveId", "clientId", "checkpoint", "name", "slug"]);
    if (b.checkpoint !== undefined && typeof b.checkpoint !== "boolean" && typeof b.checkpoint !== "string") throw new HttpError(400, "invalid", '"checkpoint" must be a boolean or a reason.', { field: "checkpoint" });
    const checkpoint = !!b.checkpoint && b.checkpoint !== "autosave";
    let label = v.label(b.name);
    if (checkpoint && !label && b.checkpoint === "mode-switch") label = "Before source edit";
    const r = await store.saveDraft(env.DB, id, {
      source: v.source(b.source),
      baseVersion: v.version(b.baseVersion),
      saveId: v.optionalId(b.saveId, "saveId"),
      clientId: v.optionalId(b.clientId, "clientId"),
      checkpoint,
      label,
      slug: b.slug === undefined || b.slug === null ? null : v.slug(b.slug),
    }, now);
    return json(r);
  })
  .on("GET", "/api/documents/:id/revisions", async (_req, p, { env }) => {
    // Newest first, capped; X-Studio-Total says how many exist, so a client can say what is not shown.
    const list = await store.listRevisions(env.DB, v.id(p.id, "id"));
    return json(list.items, 200, { "X-Studio-Total": String(list.total) });
  })
  .on("GET", "/api/documents/:id/revisions/:rid", async (_req, p, { env }) => json(await store.getRevision(env.DB, v.id(p.id, "id"), v.id(p.rid, "rid"))))
  .on("POST", "/api/documents/:id/revisions/:rid/restore", async (req, p, { env, now }) => {
    const b = await readJson(req);
    v.only(b, ["baseVersion", "saveId", "clientId"]);
    return json(await store.restoreRevision(env.DB, v.id(p.id, "id"), v.id(p.rid, "rid"), { baseVersion: v.version(b.baseVersion), saveId: v.optionalId(b.saveId, "saveId"), clientId: v.optionalId(b.clientId, "clientId") }, now));
  })
  .on("POST", "/api/documents/:id/publish", async (req, p, { env, now }) => {
    // Phase C's record-only publish. Once GitHub is configured, publishing must go through the
    // commit pipeline below, so a document can never be marked published without being committed.
    if (githubConfigured(env)) throw new HttpError(409, "use_pipeline", "Publishing commits to GitHub: use /publish/prepare.");
    const b = await readJson(req);
    v.only(b, ["baseVersion", "clientId"]);
    return json(await store.publish(env.DB, v.id(p.id, "id"), v.version(b.baseVersion), v.optionalId(b.clientId, "clientId"), now));
  })
  .on("POST", "/api/documents/:id/publish/prepare", async (req, p, c) => {
    const b = await readJson(req);
    v.only(b, ["publishId", "baseVersion", "kind"]);
    const kind = b.kind ?? "publish";
    if (kind !== "publish" && kind !== "unpublish") throw new HttpError(400, "invalid", '"kind" must be "publish" or "unpublish".', { field: "kind" });
    gh(c); // fail early (503) when publishing is not configured
    return json(await pub.prepare(c.env.DB, v.id(p.id, "id"), { publishId: pid(b.publishId as string), baseVersion: v.version(b.baseVersion), kind }, c.env, c.now));
  })
  .on("GET", "/api/publish/:pid", async (_req, p, { env }) => json(await pub.getJob(env.DB, pid(p.pid), env)))
  .on("POST", "/api/publish/:pid/blobs", async (req, p, c) => {
    await req.body?.cancel().catch(() => undefined);
    return json(await pub.uploadBlobs(c.env.DB, c.env.MEDIA, gh(c), pid(p.pid), c.env, c.now));
  })
  .on("POST", "/api/publish/:pid/commit", async (req, p, c) => {
    await req.body?.cancel().catch(() => undefined);
    return json(await pub.commit(c.env.DB, gh(c), pid(p.pid), c.env, c.now));
  })
  .on("GET", "/api/publish/:pid/deploy", async (_req, p, c) => json(await pub.deployStatus(c.env.DB, gh(c), pid(p.pid), c.env)))
  .on("GET", "/api/media", async (_req, _p, { env }) => json(await media.listMedia(env.DB)))
  .on("POST", "/api/media", async (req, _p, { env, now }) => {
    const r = await media.createMedia(env.DB, await readJson(req), now);
    return json(r.media, r.created ? 201 : 200);
  })
  .on("GET", "/api/media/:id", async (_req, p, { env }) => json(await media.getMedia(env.DB, mediaId(p.id))))
  .on("PATCH", "/api/media/:id", async (req, p, { env, now }) => json(await media.patchMedia(env.DB, mediaId(p.id), await readJson(req), now)))
  .on("DELETE", "/api/media/:id", async (_req, p, { env, url }) => json(await media.deleteMedia(env.DB, env.MEDIA, mediaId(p.id), url.searchParams.get("force") === "1")))
  .on("PUT", "/api/media/:id/files/:name", async (req, p, { env, now }) => json(await media.putFile(env.DB, env.MEDIA, req, mediaId(p.id), p.name, now)))
  .on("GET", "/api/media/:id/files/:name", async (req, p, { env }) => media.serveFile(env.DB, env.MEDIA, req, mediaId(p.id), p.name))
  .on("GET", "/api/export", async (_req, _p, { env, url, now }) => {
    const format = url.searchParams.get("format") ?? "json";
    const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
    if (format === "json") {
      const data = await store.exportAll(env.DB, url.searchParams.get("revisions") === "1");
      return raw(JSON.stringify({ ...data, exportedAt: new Date(now).toISOString() }), "application/json; charset=utf-8", { "Content-Disposition": `attachment; filename="survey-studio-${stamp}.json"` });
    }
    if (format === "markdown") {
      const data = await store.exportAll(env.DB, false);
      const files: { name: string; content: string }[] = [];
      for (const d of data.documents) {
        files.push({ name: `survey-studio/drafts/${d.collection}/${d.slug}.md`, content: d.source });
        if (d.publishedSource !== null) files.push({ name: `survey-studio/published/${d.collection}/${d.slug}.md`, content: d.publishedSource });
      }
      const manifest = data.documents.map(({ source: _s, publishedSource: _p, ...meta }) => meta);
      files.push({ name: "survey-studio/manifest.json", content: JSON.stringify({ format: data.format, formatVersion: data.formatVersion, exportedAt: new Date(now).toISOString(), documents: manifest }, null, 2) + "\n" });
      return raw(tar(files, Math.floor(now / 1000)), "application/x-tar", { "Content-Disposition": `attachment; filename="survey-studio-${stamp}.tar"` });
    }
    throw new HttpError(400, "invalid", 'format must be "json" or "markdown".', { field: "format" });
  });

function mediaId(x: string): string {
  if (!media.MEDIA_ID_RE.test(x)) throw new HttpError(404, "not_found", `No image "${x}".`);
  return x;
}

export interface HandleOptions {
  verifier?: AccessVerifier;
  now?: () => number;
  /** fetch for outbound GitHub requests (tests). */
  fetch?: typeof fetch;
  /** Rate limiter (tests pass their own; production uses one per isolate). */
  limiter?: RateLimiter;
}

const isolateLimiter = new RateLimiter();

export async function handle(req: Request, env: Env, opts: HandleOptions = {}): Promise<Response> {
  return withSecurityHeaders(await route(req, env, opts));
}

async function route(req: Request, env: Env, opts: HandleOptions): Promise<Response> {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return errorResponse(new HttpError(400, "bad_request", "Bad request."));
  }
  try {
    // Authenticate first, for every path: with `run_worker_first: ["/api/*"]` only /api reaches the
    // Worker, but if a config change ever routed anything else here it must not answer unauthenticated.
    const user = await authenticate(req, env, opts.verifier);
    if (!user) throw new HttpError(401, "unauthenticated", "Sign in to use the studio.");
    if (crossSite(req)) throw new HttpError(403, "cross_site", "Cross-site requests are not allowed.");
    if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req)) throw new HttpError(403, "bad_origin", "Cross-origin writes are not allowed.");
    if (!url.pathname.startsWith("/api/")) throw new HttpError(404, "not_found", "Not found.");
    const m = router.match(req.method, url.pathname);
    if (m === "method") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
    if (!m) throw new HttpError(404, "not_found", "Not found.");
    const now = (opts.now ?? Date.now)();
    const bucket = bucketFor(req.method, url.pathname);
    if (bucket) {
      const wait = (opts.limiter ?? isolateLimiter).take(bucket, now);
      if (wait) {
        await req.body?.cancel().catch(() => undefined);
        const r = errorResponse(new HttpError(429, "rate_limited", "Too many requests. Wait a moment and try again.", { retryAfter: wait }));
        r.headers.set("Retry-After", String(wait));
        return r;
      }
    }
    return await m.handler(req, m.params, { env, user, now, url, fetch: opts.fetch });
  } catch (e) {
    if (e instanceof HttpError) return errorResponse(e);
    // Log the kind of failure only: messages can quote request data (draft text) and must never
    // carry a token. The client gets a generic message.
    console.error("studio api error", req.method, url.pathname, e instanceof Error ? e.name : typeof e);
    return errorResponse(new HttpError(500, "internal", "The server could not complete the request."));
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return handle(req, env);
  },
} satisfies ExportedHandler<Env>;
