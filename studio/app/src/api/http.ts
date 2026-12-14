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
import type { Resolvers } from "@survey-studio/render";
import { TERRAIN } from "./seed.ts";
import { publicUrl, publishChecks, publishPlan } from "./plan.ts";
import {
  AuthError,
  ConflictError,
  NotFoundError,
  OfflineError,
  SaveError,
  type Collection,
  type DocSummary,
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

  constructor(o: HttpApiOptions = {}) {
    this.base = o.base ?? "";
    this.f = o.fetch ?? ((...a) => fetch(...a));
    this.clientId = o.clientId ?? randomId("tab_");
    this.timeoutMs = o.timeoutMs ?? 20_000;
    this.online = o.online ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
  }

  // ---------------- transport ----------------

  private async request<T>(method: string, path: string, body?: unknown, opts: { keepalive?: boolean } = {}): Promise<T> {
    if (!this.online()) throw new OfflineError();
    const json = body === undefined ? undefined : JSON.stringify(body);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.f(this.base + path, {
        method,
        headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
        body: json,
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
    throw new SaveError(msg, res.status, typeof data?.field === "string" ? data.field : undefined);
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

  // ---------------- publishing (Phase C: recorded in D1; Phase E adds the GitHub commit) ----------------

  async publishPlan(id: string): Promise<PublishPlan> {
    const [doc, all] = await Promise.all([this.getDocument(id), this.listDocuments()]);
    this.planned.set(id, doc.version);
    return publishPlan(doc, publishChecks(doc, all, this.resolvers()));
  }

  async publish(id: string, onStep?: (s: PublishStep) => void): Promise<PublishResult> {
    onStep?.("validate");
    const version = this.planned.get(id);
    if (version === undefined) throw new SaveError("Review the changes before publishing.");
    const [doc, all] = await Promise.all([this.getDocument(id), this.listDocuments()]);
    if (doc.version !== version) throw new SaveError("The document changed after you reviewed it. Review it again; nothing was published.");
    if (publishChecks(doc, all, this.resolvers()).some((c) => c.level === "error")) throw new SaveError("Publishing is blocked by validation errors.");
    onStep?.("render");
    onStep?.("commit");
    let r: { version: number; publishedAt: string; hash: string };
    try {
      r = await this.request("POST", `/api/documents/${encodeURIComponent(id)}/publish`, { baseVersion: version, clientId: this.clientId });
    } catch (e) {
      if (e instanceof ConflictError) throw new SaveError("The document changed after you reviewed it. Nothing was published.");
      throw e;
    }
    onStep?.("deploy");
    this.planned.delete(id);
    return { url: publicUrl(doc), commit: r.hash.slice(0, 7), publishedAt: r.publishedAt };
  }

  // ---------------- helpers ----------------

  resolvers(): Resolvers {
    const docs = [...this.known.values()];
    return {
      terrain: (study) => {
        const t = TERRAIN.find((x) => x.id === study);
        return t && { title: t.caption, alt: t.description, src: `/terrain/${t.id}/static.svg` };
      },
      project: (pid) => {
        const d = docs.find((x) => x.collection === "projects" && x.slug === pid && x.status !== "draft");
        return d && { title: d.title, description: d.description, href: `/projects/${d.slug}` };
      },
      article: (slug) => {
        const d = docs.find((x) => x.collection === "notes" && x.slug === slug && x.status !== "draft");
        return d && { title: d.title, description: d.description, href: `/notes/${d.slug}`, date: d.publishedAt?.slice(0, 10) };
      },
    };
  }

  exportUrl(format: "json" | "markdown"): string {
    return `${this.base}/api/export?format=${format}`;
  }
}
