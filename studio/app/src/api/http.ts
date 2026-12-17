/**
 * StudioApi over HTTP, against the Worker in studio/worker (`wrangler dev` locally; the Vite dev
 * server proxies /api to it). Errors are typed so the save controller can tell them apart:
 *
 *   network failure, timeout, navigator offline   → OfflineError  (retry when back online)
 *   401, or a redirect to the Access login page    → AuthError     (keep edits, ask to sign in)
 *   409 with the server's copy                     → ConflictError (never overwrite silently)
 *   404                                            → NotFoundError
 *   anything else that is not 2xx                  → SaveError     (retry with backoff)
 */
import { parseMediaUrl, siteResolvers, mediaRefs, type MediaManifest, type Resolvers } from "@survey-studio/render";
import { TERRAIN } from "./seed.ts";
import { studioMediaUrl, uploadImage } from "../media/upload.ts";
import { publicUrl, publishChecks, publishPlan } from "./plan.ts";
import {
  AuthError,
  ConflictError,
  NotFoundError,
  OfflineError,
  SaveError,
  MediaInUseError,
  type Collection,
  type DeployStatus,
  type DocSummary,
  type MediaItem,
  type MediaMeta,
  type PublishProgress,
  type UploadProgress,
  type ListQuery,
  type PublishPlan,
  type PublishResult,
  type PublishStep,
  type Revision,
  type RevisionMeta,
  type SaveRequest,
  type SaveResult,
  type StudioClient,
  type StudioDocument,
} from "./types.ts";

export interface HttpApiOptions {
  /** Origin + prefix of the API; default "" (same origin, paths start with /api). */
  base?: string;
  fetch?: typeof fetch;
  /** This tab's id, sent with writes (autosave coalescing is per tab). */
  clientId?: string;
  /** Abort a request after this long (ms). Default 20 s. */
  timeoutMs?: number;
  /** Is the browser online? Default: navigator.onLine. */
  online?: () => boolean;
  /** Where publish ids are kept between attempts (default: sessionStorage). */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
}

export function randomId(prefix = ""): string {
  const b = new Uint8Array(10);
  crypto.getRandomValues(b);
  return prefix + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Keepalive request bodies are capped by browsers at 64 KiB; stay under it (UTF-8 worst case). */
const KEEPALIVE_LIMIT = 60_000;

export class HttpApi implements StudioClient {
  readonly kind = "http" as const;
  readonly clientId: string;
  private base: string;
  private f: typeof fetch;
  private timeoutMs: number;
  private online: () => boolean;
  /** Last seen summaries, for the synchronous project/article resolvers. */
  private known = new Map<string, DocSummary>();
  /** The version each publish plan was computed for: publishing anything else is refused. */
  private planned = new Map<string, number>();
  /** Last seen media records, for the synchronous media resolver. */
  private media = new Map<string, MediaItem>();
  private storage: HttpApiOptions["storage"];

  constructor(o: HttpApiOptions = {}) {
    this.base = o.base ?? "";
    this.f = o.fetch ?? ((...a) => fetch(...a));
    this.clientId = o.clientId ?? randomId("tab_");
    this.timeoutMs = o.timeoutMs ?? 20_000;
    this.online = o.online ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
    this.storage = o.storage !== undefined ? o.storage : typeof sessionStorage !== "undefined" ? sessionStorage : null;
  }

  // ---------------- transport ----------------

  private async request<T>(method: string, path: string, body?: unknown, opts: { keepalive?: boolean; raw?: { bytes: Uint8Array; type: string }; timeoutMs?: number } = {}): Promise<T> {
    if (!this.online()) throw new OfflineError();
    const json = body === undefined ? undefined : JSON.stringify(body);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? this.timeoutMs);
    let res: Response;
    try {
      res = await this.f(this.base + path, {
        method,
        headers: opts.raw ? { Accept: "application/json", "Content-Type": opts.raw.type } : body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
        body: opts.raw ? (opts.raw.bytes as BodyInit) : json,
        // A save sent while the page is going away (pagehide) survives the page if it is small:
        // browsers cap keepalive bodies at 64 KiB in total.
        ...(opts.keepalive && json !== undefined && json.length * 3 < KEEPALIVE_LIMIT ? { keepalive: true } : {}),
        credentials: "same-origin",
        cache: "no-store",
        // Cloudflare Access answers an expired session with a redirect to its login page.
        redirect: "manual",
        signal: ctl.signal,
      });
    } catch {
      throw new OfflineError();
    } finally {
      clearTimeout(timer);
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400) || res.status === 401) throw new AuthError();
    let data: any = null;
    const text = await res.text().catch(() => "");
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.ok) {
      if (data === null && text) throw new SaveError("The server sent an unreadable response.");
      return data as T;
    }
    if (res.status === 409 && data?.current) throw new ConflictError(data.current);
    if (res.status === 404 && data?.error === "not_found") throw new NotFoundError(path.split("/")[3] ?? path);
    const msg = typeof data?.message === "string" ? data.message : `The server returned ${res.status}${res.statusText ? ` ${res.statusText}` : ""}.`;
    throw new SaveError(msg, res.status, typeof data?.field === "string" ? data.field : undefined, typeof data?.error === "string" ? data.error : undefined, data && typeof data === "object" ? data : undefined);
  }

  private remember(list: DocSummary[], complete: boolean) {
    if (complete) this.known.clear();
    for (const d of list) this.known.set(d.id, d);
  }

  // ---------------- reads ----------------

  async listDocuments(q: ListQuery = {}): Promise<DocSummary[]> {
    const p = new URLSearchParams();
    if (q.collection) p.set("collection", q.collection);
    if (q.status) p.set("status", q.status);
    if (q.search?.trim()) p.set("search", q.search.trim());
    if (q.sort) p.set("sort", q.sort);
    const qs = p.toString();
    const list = await this.request<DocSummary[]>("GET", `/api/documents${qs ? `?${qs}` : ""}`);
    this.remember(list, !qs);
    return list;
  }

  async getDocument(id: string): Promise<StudioDocument> {
    const d = await this.request<StudioDocument>("GET", `/api/documents/${encodeURIComponent(id)}`);
    this.remember([d], false);
    return d;
  }

  listRevisions(id: string): Promise<RevisionMeta[]> {
    return this.request("GET", `/api/documents/${encodeURIComponent(id)}/revisions`);
  }

  getRevision(id: string, revisionId: string): Promise<Revision> {
    return this.request("GET", `/api/documents/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}`);
  }

  // ---------------- writes ----------------

  async createDocument(collection: Collection): Promise<StudioDocument> {
    // The id is chosen here so a retried create returns the same document instead of a second one.
    const id = `${collection}-${randomId()}`;
    const body = { id, collection, clientId: this.clientId };
    let d: StudioDocument;
    try {
      d = await this.request<StudioDocument>("POST", "/api/documents", body);
    } catch (e) {
      if (!(e instanceof OfflineError) || !this.online()) throw e;
      d = await this.request<StudioDocument>("POST", "/api/documents", body);
    }
    this.remember([d], false);
    return d;
  }

  async saveDraft(id: string, req: SaveRequest, opts: { urgent?: boolean } = {}): Promise<SaveResult> {
    const body: Record<string, unknown> = { source: req.source, baseVersion: req.baseVersion, clientId: req.clientId ?? this.clientId };
    if (req.saveId) body.saveId = req.saveId;
    if (req.checkpoint) body.checkpoint = req.checkpoint;
    if (req.name) body.name = req.name;
    if (req.slug) body.slug = req.slug;
    const r = await this.request<SaveResult>("PUT", `/api/documents/${encodeURIComponent(id)}/draft`, body, { keepalive: opts.urgent });
    // Never let a malformed 2xx (a misbehaving proxy) be taken as an acknowledgement.
    if (!r || !Number.isSafeInteger(r.version) || typeof r.savedAt !== "string") throw new SaveError("The studio sent an answer that could not be read.", 502);
    return r;
  }

  restoreRevision(id: string, revisionId: string, baseVersion: number): Promise<StudioDocument> {
    return this.request("POST", `/api/documents/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}/restore`, { baseVersion, saveId: randomId("restore_"), clientId: this.clientId });
  }

  async deleteDocument(id: string, version: number): Promise<void> {
    try {
      await this.request("DELETE", `/api/documents/${encodeURIComponent(id)}?version=${version}`);
    } catch (e) {
      // Already gone (a retry whose first answer was lost, or another tab): that is what was asked.
      if (!(e instanceof NotFoundError)) throw e;
    }
    this.known.delete(id);
  }

  // ---------------- publishing (Phase C: recorded in D1; Phase E adds the GitHub commit) ----------------

  async publishPlan(id: string): Promise<PublishPlan> {
    const [doc, all] = await Promise.all([this.getDocument(id), this.listDocuments(), this.listMedia().catch(() => [])]);
    this.planned.set(id, doc.version);
    return publishPlan(doc, publishChecks(doc, all, this.resolvers()));
  }

  async publish(id: string, onStep?: (s: PublishStep, p?: PublishProgress) => void): Promise<PublishResult> {
    onStep?.("validate");
    const version = this.planned.get(id);
    if (version === undefined) throw new SaveError("Review the changes before publishing.");
    const [doc, all] = await Promise.all([this.getDocument(id), this.listDocuments(), this.listMedia().catch(() => [])]);
    if (doc.version !== version) throw new SaveError("The document changed after you reviewed it. Review it again; nothing was published.");
    if (publishChecks(doc, all, this.resolvers()).some((c) => c.level === "error")) throw new SaveError("Publishing is blocked by validation errors.");
    onStep?.("render");
    const r = await this.pipeline(doc, "publish", version, onStep);
    this.planned.delete(id);
    return r;
  }

  async unpublish(id: string, onStep?: (s: PublishStep, p?: PublishProgress) => void): Promise<PublishResult> {
    onStep?.("validate");
    const doc = await this.getDocument(id);
    if (doc.publishedSource === null) throw new SaveError("This document is not published.");
    return this.pipeline(doc, "unpublish", doc.version, onStep);
  }

  /**
   * prepare → blobs (batches) → commit, against the Worker (src/publish.ts). The publish id is kept
   * in sessionStorage per document, kind and version: "Try again" after a lost answer reuses it, and
   * the Worker answers a repeated id with the existing job (or the commit it already made), so a
   * retry can never publish twice.
   */
  private async pipeline(doc: StudioDocument, kind: "publish" | "unpublish", version: number, onStep?: (s: PublishStep, p?: PublishProgress) => void): Promise<PublishResult> {
    const key = `survey-studio:publish:${doc.id}:${kind}:${version}`;
    let publishId = this.storage?.getItem(key) ?? null;
    if (!publishId) {
      publishId = randomId("pub_");
      try {
        this.storage?.setItem(key, publishId);
      } catch {
        /* storage unavailable: a retry makes a new job, still guarded by the version check */
      }
    }
    const docPath = `/api/documents/${encodeURIComponent(doc.id)}`;
    let job: PublishJob;
    try {
      job = await this.request<PublishJob>("POST", `${docPath}/publish/prepare`, { publishId, baseVersion: version, kind });
    } catch (e) {
      if (e instanceof SaveError && e.code === "publishing_not_configured" && kind === "publish") return this.recordOnly(doc, version, onStep);
      throw this.publishError(e);
    }
    const pj = `/api/publish/${encodeURIComponent(publishId)}`;
    try {
      if (job.status !== "recorded" && job.blobs.total > 0) {
        const total = job.blobs.total;
        onStep?.("upload", { done: total - job.blobs.remaining, total });
        while (job.blobs.remaining > 0) {
          const before = job.blobs.remaining;
          job = await this.request<PublishJob>("POST", `${pj}/blobs`, undefined, { timeoutMs: 60_000 });
          onStep?.("upload", { done: total - job.blobs.remaining, total });
          if (job.blobs.remaining >= before) throw new SaveError("Uploading images to GitHub made no progress. Nothing was published.");
        }
      }
      onStep?.("commit");
      if (job.status !== "recorded") job = await this.request<PublishJob>("POST", `${pj}/commit`, undefined, { timeoutMs: 60_000 });
    } catch (e) {
      throw this.publishError(e);
    }
    onStep?.("deploy");
    try {
      this.storage?.removeItem(key);
    } catch {
      /* ignore */
    }
    const url = job.url ?? publicUrl(doc);
    return { url, commit: (job.commit ?? "").slice(0, 7), commitUrl: job.commitUrl, publishedAt: job.publishedAt ?? new Date().toISOString(), publishId, status: job.status === "recorded" ? (job.docStatus ?? undefined) : undefined };
  }

  /** Local development without a GitHub token: Phase C's record-only publish (no commit). */
  private async recordOnly(doc: StudioDocument, version: number, onStep?: (s: PublishStep) => void): Promise<PublishResult> {
    onStep?.("commit");
    let r: { version: number; publishedAt: string; hash: string };
    try {
      r = await this.request("POST", `/api/documents/${encodeURIComponent(doc.id)}/publish`, { baseVersion: version, clientId: this.clientId });
    } catch (e) {
      if (e instanceof ConflictError) throw new SaveError("The document changed after you reviewed it. Nothing was published.");
      throw e;
    }
    onStep?.("deploy");
    return { url: publicUrl(doc), commit: r.hash.slice(0, 7), commitUrl: null, publishedAt: r.publishedAt };
  }

  private publishError(e: unknown): Error {
    if (e instanceof OfflineError) return new SaveError("The connection dropped while publishing, so the studio does not know whether GitHub got the commit. Try again: a retry finishes the same publish and never commits twice.");
    if (e instanceof ConflictError) return new SaveError("The document changed after you reviewed it. Review it again; nothing was published.", 409);
    return e as Error;
  }

  async deployStatus(publishId: string): Promise<DeployStatus | null> {
    try {
      const r = await this.request<{ run: DeployStatus | null }>("GET", `/api/publish/${encodeURIComponent(publishId)}/deploy`);
      return r.run ?? null;
    } catch {
      return null;
    }
  }

  // ---------------- media ----------------

  async listMedia(): Promise<MediaItem[]> {
    const list = await this.request<MediaItem[]>("GET", "/api/media");
    this.media.clear();
    for (const m of list) this.media.set(m.id, m);
    return list;
  }

  async uploadMedia(file: File | Blob, meta: MediaMeta = {}, onProgress?: (p: UploadProgress) => void): Promise<MediaItem> {
    const m = await uploadImage(
      file,
      meta,
      {
        register: (body) => this.request<MediaItem>("POST", "/api/media", body),
        put: async (id, name, bytes, type) => (await this.request<{ media: MediaItem }>("PUT", `/api/media/${id}/files/${encodeURIComponent(name)}`, undefined, { raw: { bytes, type }, timeoutMs: 120_000 })).media,
      },
      onProgress,
    );
    this.media.set(m.id, m);
    return m;
  }

  async updateMedia(id: string, meta: MediaMeta): Promise<MediaItem> {
    const m = await this.request<MediaItem>("PATCH", `/api/media/${encodeURIComponent(id)}`, meta);
    this.media.set(m.id, m);
    return m;
  }

  async deleteMedia(id: string, force = false): Promise<void> {
    try {
      await this.request("DELETE", `/api/media/${encodeURIComponent(id)}${force ? "?force=1" : ""}`);
    } catch (e) {
      if (e instanceof SaveError && (e.code === "media_in_use" || e.code === "media_published")) throw new MediaInUseError(e.message, (e.data?.usage as MediaItem["usage"]) ?? [], e.code === "media_published");
      throw e;
    }
    this.media.delete(id);
  }

  mediaSrc(url: string): string {
    const ref = parseMediaUrl(url);
    return ref ? studioMediaUrl(this.base, ref.id, ref.name) : url;
  }

  // ---------------- helpers ----------------

  resolvers(): Resolvers {
    const docs = [...this.known.values()];
    return siteResolvers({
      entries: docs.map((d) => ({ collection: d.collection, slug: d.slug, title: d.title, description: d.description, date: d.publishedAt?.slice(0, 10), hidden: d.status === "draft" })),
      terrain: TERRAIN,
      media: [...this.media.values()].map(manifestOf),
      mediaUrl: (id, name) => studioMediaUrl(this.base, id, name),
    });
  }

  exportUrl(format: "json" | "markdown"): string {
    return `${this.base}/api/export?format=${format}`;
  }
}

/** The Worker's publish job (src/publish.ts jobOut + result). */
interface PublishJob {
  publishId: string;
  status: "prepared" | "recorded" | "failed";
  commit: string | null;
  commitUrl: string | null;
  error: string | null;
  blobs: { total: number; remaining: number; remainingBytes: number };
  url?: string;
  publishedAt?: string | null;
  docStatus?: "draft" | "published" | "changed" | null;
}

/** A media record as the shared resolvers see it: only uploaded derivatives. */
export function manifestOf(m: MediaItem): MediaManifest {
  return { v: 1, id: m.id, width: m.width, height: m.height, files: m.files.filter((f) => f.uploaded).map(({ uploaded: _u, ...f }) => f) };
}

export { mediaRefs };
