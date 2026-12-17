/**
 * In-memory fake of the studio API, persisted to localStorage so a refresh keeps edits.
 * It behaves like the real server where it matters for the UI: latency, monotonically increasing
 * versions, conflict detection on stale base versions, offline and failure modes, revision
 * checkpoints (not one per keystroke) and a staged publish. Phase C swaps in the Worker client.
 */
import { mediaRefs, parseDocument, siteResolvers, splitFrontmatter, type Resolvers } from "@survey-studio/render";
import { manifestOf } from "./http.ts";
import { uploadImage } from "../media/upload.ts";
import { buildSeed, TERRAIN } from "./seed.ts";
import { wordCount } from "../lib/text.ts";
import { publicUrl, publishChecks, publishPlan, statusOf } from "./plan.ts";
import {
  ConflictError,
  NotFoundError,
  OfflineError,
  SaveError,
  type Collection,
  type DocStatus,
  type DeployStatus,
  type DocSummary,
  type ListQuery,
  MediaInUseError,
  type MediaItem,
  type MediaMeta,
  type PublishProgress,
  type UploadProgress,
  type PublishCheck,
  type PublishPlan,
  type RevisionMeta,
  type PublishResult,
  type PublishStep,
  type Revision,
  type SaveRequest,
  type SaveResult,
  type StudioClient,
  type StudioDocument,
} from "./types.ts";

export { publicUrl, statusOf };

export interface FakeOptions {
  /** Persist here (default: localStorage when available). Pass null for memory only. */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  key?: string;
  /** Simulated round-trip in ms: [min, max]. Default [180, 420]. */
  latency?: [number, number];
  now?: () => number;
}

export interface Simulation {
  offline: boolean;
  /** Fail this many upcoming saves with a server error. */
  failNext: number;
  /** Make the next save collide with a save from "another tab". */
  conflictNext: boolean;
  /** Fail publishing at this step. */
  publishFailAt: PublishStep | null;
}

interface State {
  docs: StudioDocument[];
  revisions: Revision[];
  /** Media records (usage is computed, never stored). */
  media?: Omit<MediaItem, "usage">[];
}

/** Minimum gap between automatic revision checkpoints for one document. */
export const CHECKPOINT_MS = 10 * 60_000;

export class FakeApi implements StudioClient {
  readonly kind = "fake" as const;
  sim: Simulation = { offline: false, failNext: 0, conflictNext: false, publishFailAt: null };
  private state: State;
  private storage: FakeOptions["storage"];
  private key: string;
  private latency: [number, number];
  private now: () => number;
  /** Image bytes of this browser session: object URLs by media id (the fake keeps no files). */
  private blobs = new Map<string, string>();

  constructor(opts: FakeOptions = {}) {
    this.storage = opts.storage !== undefined ? opts.storage : typeof localStorage !== "undefined" ? localStorage : null;
    this.key = opts.key ?? "survey-studio:fake:v1";
    this.latency = opts.latency ?? [180, 420];
    this.now = opts.now ?? Date.now;
    this.state = this.load() ?? buildSeed(this.now());
    this.persist();
  }

  /** Throw away local edits and reload Alan's content from the repository. */
  reset() {
    this.state = buildSeed(this.now());
    this.persist();
  }

  // ---------------- reads ----------------

  async listDocuments(q: ListQuery = {}): Promise<DocSummary[]> {
    await this.wait(0.4);
    const s = q.search?.trim().toLowerCase();
    const list = this.state.docs.filter((d) => {
      if (q.collection && d.collection !== q.collection) return false;
      if (q.status && d.status !== q.status) return false;
      if (s) {
        const hay = `${d.title}\n${d.description}\n${d.tags.join(" ")}\n${d.slug}\n${splitFrontmatter(d.source).body}`.toLowerCase();
        if (!s.split(/\s+/).every((t) => hay.includes(t))) return false;
      }
      return true;
    });
    const sort = q.sort ?? "updated";
    list.sort((a, b) =>
      sort === "title" ? a.title.localeCompare(b.title) : sort === "created" ? b.createdAt.localeCompare(a.createdAt) : sort === "published" ? (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "") : b.updatedAt.localeCompare(a.updatedAt),
    );
    return list.map(summary);
  }

  async getDocument(id: string): Promise<StudioDocument> {
    await this.wait(0.5);
    return { ...this.find(id) };
  }

  async listRevisions(id: string): Promise<RevisionMeta[]> {
    await this.wait(0.5);
    this.find(id);
    return this.state.revisions
      .filter((r) => r.docId === id)
      .sort((a, b) => b.version - a.version || b.createdAt.localeCompare(a.createdAt))
      .map(({ source: _s, ...meta }) => meta);
  }

  async getRevision(id: string, revisionId: string): Promise<Revision> {
    await this.wait(0.3);
    const r = this.state.revisions.find((x) => x.docId === id && x.id === revisionId);
    if (!r) throw new NotFoundError(revisionId);
    return { ...r };
  }

  // ---------------- writes ----------------

  async createDocument(collection: Collection): Promise<StudioDocument> {
    await this.wait();
    this.online();
    const at = new Date(this.now()).toISOString();
    let slug = "untitled";
    for (let i = 2; this.state.docs.some((d) => d.collection === collection && d.slug === slug); i++) slug = `untitled-${i}`;
    const today = at.slice(0, 10);
    const fm = collection === "notes" ? `title: ""\ndescription: ""\ndate: ${today}\ntags: []` : collection === "workbench" ? `title: ""\ndescription: ""\ndate: ${today}\nstatus: "idea"\ntags: []` : collection === "projects" ? `title: ""\ndescription: ""\ncategory: ""\nstatus: "active"` : `title: ""\ndescription: ""`;
    const source = `---\n${fm}\n---\n\n`;
    const doc: StudioDocument = { id: `${collection}-${slug}-${this.now().toString(36)}`, collection, slug, title: "", description: "", status: "draft", tags: [], words: 0, createdAt: at, updatedAt: at, publishedAt: null, source, version: 1, publishedSource: null };
    this.state.docs.push(doc);
    this.addRevision(doc, "created");
    this.persist();
    return { ...doc };
  }

  async saveDraft(id: string, req: SaveRequest): Promise<SaveResult> {
    await this.wait();
    this.online();
    const doc = this.find(id);
    if (this.sim.failNext > 0) {
      this.sim.failNext--;
      throw new SaveError("The server returned 503 Service Unavailable.");
    }
    if (this.sim.conflictNext) {
      this.sim.conflictNext = false;
      // Another tab saved first.
      doc.version++;
      doc.updatedAt = new Date(this.now() - 20_000).toISOString();
      this.persist();
    }
    if (req.saveId && doc.headSaveId === req.saveId && req.source === doc.source) return { version: doc.version, savedAt: doc.updatedAt, status: doc.status };
    if (req.baseVersion !== doc.version) throw new ConflictError({ version: doc.version, savedAt: doc.updatedAt, source: doc.source, saveId: doc.headSaveId });
    if (req.slug !== undefined && req.slug !== doc.slug) {
      if (this.state.docs.some((d) => d !== doc && d.collection === doc.collection && d.slug === req.slug)) throw new SaveError(`Slug "${req.slug}" is already used.`);
      doc.slug = req.slug;
    }
    doc.source = req.source;
    doc.version++;
    doc.headSaveId = req.saveId ?? null;
    doc.updatedAt = new Date(this.now()).toISOString();
    derive(doc);
    const last = this.state.revisions.filter((r) => r.docId === id).sort((a, b) => b.version - a.version)[0];
    if (req.checkpoint || !last || this.now() - new Date(last.createdAt).getTime() >= CHECKPOINT_MS) this.addRevision(doc, req.checkpoint ?? "autosave", req.name);
    this.persist();
    return { version: doc.version, savedAt: doc.updatedAt, status: doc.status };
  }

  async restoreRevision(id: string, revisionId: string, baseVersion: number): Promise<StudioDocument> {
    const rev = this.state.revisions.find((r) => r.id === revisionId && r.docId === id);
    if (!rev) throw new NotFoundError(revisionId);
    const doc = this.find(id);
    // Restoring never destroys history: it is a new version (and revision) made from old content.
    const res = await this.saveDraft(id, { source: rev.source, baseVersion, checkpoint: "restored" });
    const made = this.state.revisions.find((r) => r.docId === id && r.version === res.version);
    if (made) made.note = `Restored from version ${rev.version}`;
    this.persist();
    return { ...doc };
  }

  // ---------------- publishing (design-stage fake: no GitHub yet) ----------------

  resolvers(): Resolvers {
    return siteResolvers({
      entries: this.state.docs.map((d) => ({ collection: d.collection, slug: d.slug, title: d.title, description: d.description, date: d.publishedAt?.slice(0, 10), hidden: !d.publishedSource })),
      terrain: TERRAIN,
      media: (this.state.media ?? []).map((m) => manifestOf({ ...m, usage: [] })),
      mediaUrl: (id) => this.blobs.get(id) ?? MISSING_IMAGE,
    });
  }

  mediaSrc(url: string): string {
    const m = /^\/media\/([a-f0-9]{16})\//.exec(url);
    return m ? (this.blobs.get(m[1]) ?? MISSING_IMAGE) : url;
  }

  checks(doc: Pick<StudioDocument, "source" | "collection" | "slug" | "id" | "publishedSource">): PublishCheck[] {
    return publishChecks(doc, this.state.docs, this.resolvers());
  }

  async publishPlan(id: string): Promise<PublishPlan> {
    await this.wait(0.6);
    const doc = this.find(id);
    return publishPlan(doc, this.checks(doc));
  }

  async publish(id: string, onStep?: (s: PublishStep, p?: PublishProgress) => void): Promise<PublishResult> {
    const doc = this.find(id);
    const images = mediaRefs(doc.source).length;
    const steps: PublishStep[] = images ? ["validate", "render", "upload", "commit", "deploy"] : ["validate", "render", "commit", "deploy"];
    for (const s of steps) {
      onStep?.(s, s === "upload" ? { done: 0, total: images } : undefined);
      await this.wait(s === "deploy" ? 3 : 1.6);
      if (s === "upload") onStep?.(s, { done: images, total: images });
      this.online();
      if (s === "validate" && this.checks(doc).some((c) => c.level === "error")) throw new SaveError("Publishing is blocked by validation errors.");
      if (this.sim.publishFailAt === s) {
        this.sim.publishFailAt = null;
        throw new SaveError(s === "commit" ? "GitHub rejected the commit (409: the branch moved). Nothing was published." : `The ${s} step failed. Nothing was published.`);
      }
    }
    const at = new Date(this.now()).toISOString();
    doc.publishedSource = doc.source;
    doc.publishedAt = at;
    derive(doc);
    this.addRevision(doc, "published");
    this.persist();
    return { url: publicUrl(doc), commit: Math.abs(hash(doc.source)).toString(16).padStart(7, "0").slice(0, 7), commitUrl: null, publishedAt: at, status: doc.status };
  }

  async unpublish(id: string, onStep?: (s: PublishStep, p?: PublishProgress) => void): Promise<PublishResult> {
    const doc = this.find(id);
    if (doc.publishedSource === null) throw new SaveError("This document is not published.");
    for (const s of ["validate", "commit", "deploy"] as PublishStep[]) {
      onStep?.(s);
      await this.wait(1.2);
      this.online();
    }
    const url = publicUrl(doc);
    doc.publishedSource = null;
    doc.publishedAt = null;
    derive(doc);
    this.persist();
    return { url, commit: Math.abs(hash(`unpublish:${doc.id}`)).toString(16).padStart(7, "0").slice(0, 7), commitUrl: null, publishedAt: new Date(this.now()).toISOString(), status: doc.status };
  }

  async deleteDocument(id: string, version: number): Promise<void> {
    await this.wait(0.4);
    this.online();
    const doc = this.state.docs.find((d) => d.id === id);
    if (!doc) return;
    if (doc.publishedSource !== null) throw new SaveError("This is on the public site. Unpublish it first, then delete it. Nothing was deleted.", 409, undefined, "published");
    if (doc.version !== version) throw new SaveError("The document changed since this copy was loaded. Reload it and try again. Nothing was deleted.", 409, undefined, "changed");
    this.state.docs = this.state.docs.filter((d) => d.id !== id);
    this.state.revisions = this.state.revisions.filter((r) => r.docId !== id);
    this.persist();
  }

  async deployStatus(_publishId: string): Promise<DeployStatus | null> {
    return null; // the fake has no build to report on
  }

  // ---------------- media (design-stage: records persist, image bytes last for this session) ----------------

  private usage(id: string): MediaItem["usage"] {
    return this.state.docs
      .map((d) => ({ d, draft: mediaRefs(d.source).includes(id), published: d.publishedSource !== null && mediaRefs(d.publishedSource).includes(id) }))
      .filter((x) => x.draft || x.published)
      .map(({ d, draft, published }) => ({ id: d.id, collection: d.collection, slug: d.slug, title: d.title, draft, published }));
  }

  async listMedia(): Promise<MediaItem[]> {
    await this.wait(0.4);
    return (this.state.media ?? []).map((m) => ({ ...m, usage: this.usage(m.id) }));
  }

  async uploadMedia(file: File | Blob, meta: MediaMeta = {}, onProgress?: (p: UploadProgress) => void): Promise<MediaItem> {
    this.online();
    const at = () => new Date(this.now()).toISOString();
    let rec: Omit<MediaItem, "usage"> | undefined;
    return uploadImage(
      file,
      meta,
      {
        register: async (b) => {
          await this.wait(0.5);
          const existing = (this.state.media ?? []).find((m) => m.id === b.id);
          if (existing) return { ...existing, usage: this.usage(existing.id) };
          const fs = (b.files as MediaItem["files"]).map((f) => ({ ...f, uploaded: false }));
          const primary = [...fs].sort((x, y) => y.width - x.width).find((f) => f.width <= 1600) ?? fs[0];
          rec = { id: b.id as string, originalName: b.originalName as string, originalType: b.originalType as string, originalBytes: b.originalBytes as number, width: b.width as number, height: b.height as number, alt: meta.alt ?? "", caption: meta.caption ?? "", credit: meta.credit ?? "", status: "uploading", files: fs, markdownUrl: `/media/${b.id}/${primary.name}`, createdAt: at(), updatedAt: at() };
          (this.state.media ??= []).unshift(rec);
          this.persist();
          return { ...rec, usage: [] };
        },
        put: async (id, name, bytes, type) => {
          await this.wait(0.6);
          this.online();
          const m = (this.state.media ?? []).find((x) => x.id === id)!;
          const f = m.files.find((x) => x.name === name);
          if (f) {
            f.uploaded = true;
            if (!this.blobs.has(id) || name === m.markdownUrl?.split("/").pop()) this.blobs.set(id, URL.createObjectURL(new Blob([bytes as BlobPart], { type })));
          }
          if (m.files.every((x) => x.uploaded)) m.status = "ready";
          m.updatedAt = at();
          this.persist();
          return { ...m, usage: this.usage(id) };
        },
      },
      onProgress,
    );
  }

  async updateMedia(id: string, meta: MediaMeta): Promise<MediaItem> {
    await this.wait(0.4);
    this.online();
    const m = (this.state.media ?? []).find((x) => x.id === id);
    if (!m) throw new NotFoundError(id);
    for (const k of ["alt", "caption", "credit"] as const) if (meta[k] !== undefined) m[k] = meta[k]!.trim();
    m.updatedAt = new Date(this.now()).toISOString();
    this.persist();
    return { ...m, usage: this.usage(id) };
  }

  async deleteMedia(id: string, force = false): Promise<void> {
    await this.wait(0.4);
    this.online();
    const usage = this.usage(id);
    if (usage.some((u) => u.published)) throw new MediaInUseError("This image is on the public site. Remove it from the published documents (and publish them) before deleting it.", usage, true);
    if (usage.length && !force) throw new MediaInUseError(`This image is used in ${usage.length} draft${usage.length > 1 ? "s" : ""}. Delete it anyway?`, usage, false);
    this.state.media = (this.state.media ?? []).filter((m) => m.id !== id);
    const u = this.blobs.get(id);
    if (u) URL.revokeObjectURL(u);
    this.blobs.delete(id);
    this.persist();
  }

  // ---------------- internals ----------------

  private find(id: string): StudioDocument {
    const d = this.state.docs.find((x) => x.id === id);
    if (!d) throw new NotFoundError(id);
    return d;
  }

  private addRevision(doc: StudioDocument, reason: Revision["reason"], note?: string) {
    const n = this.state.revisions.length + 1;
    this.state.revisions.push({ id: `rev_${n.toString(36)}_${this.now().toString(36)}`, docId: doc.id, version: doc.version, createdAt: new Date(this.now()).toISOString(), reason, words: doc.words, source: doc.source, ...(note ? { note } : {}) });
  }

  private online() {
    const navOffline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (this.sim.offline || navOffline) throw new OfflineError();
  }

  private wait(scale = 1) {
    const [a, b] = this.latency;
    const ms = (a + Math.random() * (b - a)) * scale;
    return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
  }

  private load(): State | null {
    try {
      const raw = this.storage?.getItem(this.key);
      return raw ? (JSON.parse(raw) as State) : null;
    } catch {
      return null;
    }
  }

  private persist() {
    try {
      this.storage?.setItem(this.key, JSON.stringify(this.state));
    } catch {
      /* storage full or unavailable: the fake keeps working in memory */
    }
  }
}

function derive(doc: StudioDocument) {
  const { data } = parseDocument(doc.source);
  doc.title = typeof data.title === "string" ? data.title : "";
  doc.description = typeof data.description === "string" ? data.description : "";
  doc.tags = Array.isArray(data.tags) ? data.tags.map(String) : [];
  doc.words = wordCount(doc.source);
  doc.status = statusOf(doc);
}

function summary(d: StudioDocument): DocSummary {
  const { source: _s, version: _v, publishedSource: _p, headSaveId: _h, ...rest } = d;
  return rest;
}

function hash(s: string) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

/** Shown for library images whose bytes this browser session does not hold (the fake keeps no files). */
const MISSING_IMAGE =
  "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="10" viewBox="0 0 16 10"><rect width="16" height="10" fill="#e4e0d2"/></svg>');
