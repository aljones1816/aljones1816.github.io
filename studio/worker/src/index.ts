/**
 * Survey Studio API Worker.
 *
 *   GET    /api/health                                   liveness (still authenticated)
 *   GET    /api/documents?collection&status&search&sort  library summaries
 *   POST   /api/documents                                create (idempotent on client id)
 *   GET    /api/documents/:id                            one document with its source
 *   PUT    /api/documents/:id/draft                      save (optimistic concurrency, idempotent)
 *   GET    /api/documents/:id/revisions                  revision list (no sources)
 *   GET    /api/documents/:id/revisions/:rid             one revision with its source
 *   POST   /api/documents/:id/revisions/:rid/restore     restore as a new revision
 *   POST   /api/documents/:id/publish                    record a publish revision (Phase E: + GitHub)
 *   GET    /api/export?format=json|markdown&revisions=1  everything, for backups
 *
 * Every route is behind `authenticate` (fail-closed) and every write behind the JSON/Origin CSRF
 * checks. Handlers do little CPU work: hashing and a frontmatter read per save; rendering is
 * client-side.
 */
import { authenticate, sameOrigin, type AccessVerifier, type AuthEnv, type Identity } from "./auth.ts";
import { HttpError, errorResponse, json, raw, readJson } from "./http.ts";
import { Router } from "./router.ts";
import * as store from "./store.ts";
import * as v from "./validate.ts";
import { tar } from "./tar.ts";

export interface Env extends AuthEnv {
  DB: D1Database;
}

interface Ctx {
  env: Env;
  user: Identity;
  now: number;
  url: URL;
}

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
    const b = await readJson(req);
    v.only(b, ["baseVersion", "clientId"]);
    return json(await store.publish(env.DB, v.id(p.id, "id"), v.version(b.baseVersion), v.optionalId(b.clientId, "clientId"), now));
  })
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

export interface HandleOptions {
  verifier?: AccessVerifier;
  now?: () => number;
}

export async function handle(req: Request, env: Env, opts: HandleOptions = {}): Promise<Response> {
  const url = new URL(req.url);
  try {
    if (!url.pathname.startsWith("/api/")) throw new HttpError(404, "not_found", "Not found.");
    const user = await authenticate(req, env, opts.verifier);
    if (!user) throw new HttpError(401, "unauthenticated", "Sign in to use the studio.");
    if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req)) throw new HttpError(403, "bad_origin", "Cross-origin writes are not allowed.");
    const m = router.match(req.method, url.pathname);
    if (m === "method") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
    if (!m) throw new HttpError(404, "not_found", "Not found.");
    return await m.handler(req, m.params, { env, user, now: (opts.now ?? Date.now)(), url });
  } catch (e) {
    if (e instanceof HttpError) return errorResponse(e);
    console.error("studio api error", e);
    return errorResponse(new HttpError(500, "internal", "The server could not complete the request."));
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return handle(req, env);
  },
} satisfies ExportedHandler<Env>;
