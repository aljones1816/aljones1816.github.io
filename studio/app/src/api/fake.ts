/**
 * In-memory fake of the studio API, persisted to localStorage so a refresh keeps edits.
 * It behaves like the real server where it matters for the UI: latency, monotonically increasing
 * versions, conflict detection on stale base versions, offline and failure modes, revision
 * checkpoints (not one per keystroke) and a staged publish. Phase C swaps in the Worker client.
 */
import { parseDocument, splitFrontmatter, validate, type MdNode, type Resolvers } from "@survey-studio/render";
import { buildSeed, TERRAIN } from "./seed.ts";
import { COLLECTIONS, validateFields } from "../lib/collections.ts";
import { blockDelta, diffLines, hunks } from "../lib/diff.ts";
import { wordCount } from "../lib/text.ts";
import {
  ConflictError,
  NotFoundError,
  OfflineError,
  SaveError,
  type Collection,
  type DocStatus,
  type DocSummary,
  type ListQuery,
  type PublishCheck,
  type PublishPlan,
  type PublishResult,
  type PublishStep,
  type Revision,
  type SaveRequest,
  type SaveResult,
  type StudioApi,
  type StudioDocument,
} from "./types.ts";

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
}

/** Minimum gap between automatic revision checkpoints for one document. */
export const CHECKPOINT_MS = 10 * 60_000;

export class FakeApi implements StudioApi {
  sim: Simulation = { offline: false, failNext: 0, conflictNext: false, publishFailAt: null };
  private state: State;
  private storage: FakeOptions["storage"];
  private key: string;
  private latency: [number, number];
  private now: () => number;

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

  async listRevisions(id: string): Promise<Revision[]> {
    await this.wait(0.5);
    this.find(id);
    return this.state.revisions.filter((r) => r.docId === id).sort((a, b) => b.version - a.version || b.createdAt.localeCompare(a.createdAt));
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
    if (req.baseVersion !== doc.version) throw new ConflictError({ version: doc.version, savedAt: doc.updatedAt, source: doc.source });
    if (req.slug !== undefined && req.slug !== doc.slug) {
      if (this.state.docs.some((d) => d !== doc && d.collection === doc.collection && d.slug === req.slug)) throw new SaveError(`Slug "${req.slug}" is already used.`);
      doc.slug = req.slug;
    }
    doc.source = req.source;
    doc.version++;
    doc.updatedAt = new Date(this.now()).toISOString();
    derive(doc);
    const last = this.state.revisions.filter((r) => r.docId === id).sort((a, b) => b.version - a.version)[0];
    if (req.checkpoint || !last || this.now() - new Date(last.createdAt).getTime() >= CHECKPOINT_MS) this.addRevision(doc, req.checkpoint ?? "autosave");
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
    const docs = this.state.docs;
    return {
      terrain: (study) => {
        const t = TERRAIN.find((x) => x.id === study);
        return t && { title: t.caption, alt: t.description, src: `/terrain/${t.id}/static.svg` };
      },
      project: (pid) => {
        const d = docs.find((x) => x.collection === "projects" && x.slug === pid && x.publishedSource);
        return d && { title: d.title, description: d.description, href: `/projects/${d.slug}` };
      },
      article: (slug) => {
        const d = docs.find((x) => x.collection === "notes" && x.slug === slug && x.publishedSource);
        return d && { title: d.title, description: d.description, href: `/notes/${d.slug}`, date: d.publishedAt?.slice(0, 10) };
      },
    };
  }

  checks(doc: Pick<StudioDocument, "source" | "collection" | "slug" | "id" | "publishedSource">): PublishCheck[] {
    const parsed = parseDocument(doc.source);
    const out: PublishCheck[] = [];
    const taken = this.state.docs.some((d) => d.id !== doc.id && d.collection === doc.collection && d.slug === doc.slug);
    for (const i of validateFields(doc.collection, parsed.data, { slug: doc.slug, slugTaken: taken })) out.push({ level: i.level, message: i.message, where: "frontmatter", field: i.field });
    for (const d of validate(doc.source, this.resolvers())) {
      const isFm = d.message.startsWith("Frontmatter");
      out.push({ ...d, where: isFm ? "frontmatter" : "body" });
    }
    // Alt text everywhere, including bare images outside components.
    const seen = new Set(out.map((c) => c.line));
    walk(parsed.tree, (n) => {
      if ((n.type === "image" || n.type === "imageReference") && !(n.alt ?? "").trim()) {
        const line = n.pos ? n.pos[0] + 1 + parsed.bodyLineOffset : undefined;
        if (!out.some((c) => /alt/i.test(c.message) && c.line === line) && !seen.has(line)) out.push({ level: "warning", message: `Image ${n.url ?? ""} has no alt text.`, where: "body", line });
      }
    });
    if (!splitFrontmatter(doc.source).body.trim()) out.push({ level: "warning", message: "The body is empty.", where: "body" });
    return out;
  }

  async publishPlan(id: string): Promise<PublishPlan> {
    await this.wait(0.6);
    const doc = this.find(id);
    const checks = this.checks(doc);
    const before = doc.publishedSource ?? "";
    const a = parseDocument(before);
    const b = parseDocument(doc.source);
    const keys = [...new Set([...Object.keys(a.data), ...Object.keys(b.data)])];
    const fmt = (v: unknown) => (v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v));
    const fields = keys.filter((k) => fmt(a.data[k]) !== fmt(b.data[k])).map((k) => ({ key: k, before: fmt(a.data[k]), after: fmt(b.data[k]) }));
    const delta = blockDelta(a.body, b.body);
    const def = COLLECTIONS[doc.collection];
    return {
      checks,
      blocking: checks.some((c) => c.level === "error"),
      path: `${def.dir}/${doc.slug}.md`,
      url: publicUrl(doc),
      diff: {
        firstPublish: doc.publishedSource === null,
        blocksAdded: delta.added,
        blocksRemoved: delta.removed,
        blocksChanged: delta.changed,
        wordsBefore: doc.publishedSource ? wordCount(before) : 0,
        wordsAfter: wordCount(doc.source),
        fields: doc.publishedSource ? fields : [],
        hunks: hunks(diffLines(a.body.split("\n"), b.body.split("\n")), 1),
      },
    };
  }

  async publish(id: string, onStep?: (s: PublishStep) => void): Promise<PublishResult> {
    const doc = this.find(id);
    const steps: PublishStep[] = ["validate", "render", "commit", "deploy"];
    for (const s of steps) {
      onStep?.(s);
      await this.wait(s === "deploy" ? 3 : 1.6);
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
    return { url: publicUrl(doc), commit: Math.abs(hash(doc.source)).toString(16).padStart(7, "0").slice(0, 7), publishedAt: at };
  }

  // ---------------- internals ----------------

  private find(id: string): StudioDocument {
    const d = this.state.docs.find((x) => x.id === id);
    if (!d) throw new NotFoundError(id);
    return d;
  }

  private addRevision(doc: StudioDocument, reason: Revision["reason"]) {
    const n = this.state.revisions.length + 1;
    this.state.revisions.push({ id: `rev_${n.toString(36)}_${this.now().toString(36)}`, docId: doc.id, version: doc.version, createdAt: new Date(this.now()).toISOString(), reason, words: doc.words, source: doc.source });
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

/** Where a document appears on the public site. Workbench entries are anchors on one page. */
export function publicUrl(d: Pick<StudioDocument, "collection" | "slug">): string {
  const prefix = COLLECTIONS[d.collection].urlPrefix;
  return `https://alanjones.dev${prefix}${d.slug}${prefix.endsWith("#") ? "" : "/"}`;
}

export function statusOf(d: Pick<StudioDocument, "source" | "publishedSource">): DocStatus {
  return d.publishedSource === null ? "draft" : d.source === d.publishedSource ? "published" : "changed";
}

function summary(d: StudioDocument): DocSummary {
  const { source: _s, version: _v, publishedSource: _p, ...rest } = d;
  return rest;
}

function walk(n: MdNode, f: (n: MdNode) => void) {
  f(n);
  for (const c of n.children ?? []) walk(c, f);
}

function hash(s: string) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}
