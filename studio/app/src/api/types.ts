/**
 * The studio's API contract. Two implementations: the Worker client (http.ts, Phase C: D1 via
 * studio/worker) and an in-memory/localStorage fake (fake.ts) for tests and design demos.
 *
 * A document's `source` is the whole Markdown file (frontmatter + body), the canonical artifact
 * described in studio/docs/FORMAT.md. Everything else is derived from it or is server metadata.
 */
import type { Diagnostic, Resolvers } from "@survey-studio/render";

export type Collection = "notes" | "projects" | "workbench" | "pages";

/** draft: never published. published: public copy equals the working copy. changed: published, with unpublished edits. */
export type DocStatus = "draft" | "published" | "changed";

export interface DocSummary {
  id: string;
  collection: Collection;
  /** File name without extension; the public URL segment. */
  slug: string;
  title: string;
  description: string;
  status: DocStatus;
  tags: string[];
  words: number;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

export interface StudioDocument extends DocSummary {
  source: string;
  /** Monotonic server version; every save must name the version it was based on. */
  version: number;
  /** The source of the currently public revision, or null if never published. */
  publishedSource: string | null;
  /** The client save id that produced `version`, if any (lets crash recovery recognise its own save). */
  headSaveId?: string | null;
}

export interface SaveRequest {
  source: string;
  /** Version the client's edits are based on. A mismatch is a conflict, never a silent overwrite. */
  baseVersion: number;
  /** Ask the server to keep this save as a revision checkpoint (never coalesced or pruned). */
  checkpoint?: RevisionReason;
  /** Optional checkpoint name ("Save version…"). */
  name?: string;
  /** Rename the file (and so the public URL). */
  slug?: string;
  /** Client-generated id for this save: a retry with the same id is answered, never applied twice. */
  saveId?: string;
  /** The editor tab writing (autosaves from one tab are coalesced; different tabs never are). */
  clientId?: string;
}

export interface SaveResult {
  version: number;
  savedAt: string;
  status: DocStatus;
}

/** List caps of the Worker (studio/worker/src/store.ts). A list this long may be cut: say so. */
export const MAX_LISTED_DOCUMENTS = 2000;
export const MAX_LISTED_REVISIONS = 1000;

export type RevisionReason = "created" | "autosave" | "checkpoint" | "published" | "restored" | "mode-switch" | "imported";

/** A revision as listed: no source (lists stay small); fetch one with getRevision. */
export interface RevisionMeta {
  id: string;
  docId: string;
  version: number;
  createdAt: string;
  reason: RevisionReason;
  /** Checkpoint name or note, e.g. "Restored from version 12". */
  note?: string;
  words: number;
}

export interface Revision extends RevisionMeta {
  source: string;
}

export interface ListQuery {
  search?: string;
  collection?: Collection;
  status?: DocStatus;
  sort?: "updated" | "created" | "published" | "title";
}

export interface PublishCheck extends Diagnostic {
  /** Where the problem is, so the checklist can jump to it. */
  where: "frontmatter" | "body";
  field?: string;
}

export interface DiffLine {
  op: "add" | "del" | "same";
  text: string;
}

export interface DiffSummary {
  firstPublish: boolean;
  blocksAdded: number;
  blocksRemoved: number;
  blocksChanged: number;
  wordsBefore: number;
  wordsAfter: number;
  fields: { key: string; before: string | null; after: string | null }[];
  /** Body diff in Markdown lines, collapsed around changes. */
  hunks: DiffLine[][];
}

export interface PublishPlan {
  checks: PublishCheck[];
  blocking: boolean;
  diff: DiffSummary;
  /** Repository path that publishing writes, and the public URL it becomes. */
  path: string;
  url: string;
}

/** validate and render run in the browser; record is the Worker's D1 transaction; deploy is the site rebuild. */
export type PublishStep = "validate" | "render" | "record" | "deploy";

/** Whether the public site's rebuild was started after a change to what is public. */
export interface Rebuild {
  started: boolean;
  /** Why it was not: a message, or "not_configured" (local development, no GitHub token). */
  error: string | null;
}

export interface PublishResult {
  url: string;
  publishedAt: string;
  /** The server's publish record, for the rebuild status. */
  publishId?: string;
  /** Status of the document after publishing. */
  status?: DocStatus;
  /** The rebuild that puts the change on the public site. */
  rebuild: Rebuild;
}

/** The public site's rebuild for a publish commit (GitHub Actions), when it can be read. */
export interface DeployStatus {
  status: "queued" | "in_progress" | "completed" | string;
  conclusion: string | null;
  url: string | null;
}

// ---------------- media ----------------

export interface MediaFileInfo {
  name: string;
  width: number;
  height: number;
  type: string;
  bytes: number;
  uploaded: boolean;
}

export interface MediaUsage {
  id: string;
  collection: string;
  slug: string;
  title: string;
  /** The working copy uses it. */
  draft: boolean;
  /** The public copy uses it. */
  published: boolean;
}

export interface MediaItem {
  id: string;
  originalName: string;
  originalType: string;
  originalBytes: number;
  width: number;
  height: number;
  alt: string;
  caption: string;
  credit: string;
  status: "uploading" | "ready";
  files: MediaFileInfo[];
  /** What to write in Markdown: `/media/<id>/<width>.<ext>`. */
  markdownUrl: string | null;
  createdAt: string;
  updatedAt: string;
  usage: MediaUsage[];
}

export interface MediaMeta {
  alt?: string;
  caption?: string;
  credit?: string;
}

export interface UploadProgress {
  phase: "process" | "upload";
  /** Fraction 0–1 of the phase. */
  fraction: number;
}

/** Deleting an image that is used: `published` means it is refused; otherwise confirm with force. */
export class MediaInUseError extends Error {
  constructor(
    message: string,
    public usage: MediaUsage[],
    public published: boolean,
  ) {
    super(message);
    this.name = "MediaInUseError";
  }
}

export interface ServerCopy {
  version: number;
  savedAt: string;
  source: string;
  /** The save id that produced this version, when the server knows it. */
  saveId?: string | null;
}

export class ConflictError extends Error {
  constructor(public current: ServerCopy) {
    super("The document changed elsewhere since this copy was loaded.");
    this.name = "ConflictError";
  }
}
/**
 * The session is missing or expired (401). Says nothing about where the edits are: whether they are
 * kept on this device depends on the local journal, which the editor reports separately.
 */
export class AuthError extends Error {
  constructor(message = "Your studio session has expired. Sign in again to keep saving.") {
    super(message);
    this.name = "AuthError";
  }
}
export class OfflineError extends Error {
  constructor() {
    super("The studio is offline.");
    this.name = "OfflineError";
  }
}
export class SaveError extends Error {
  /** HTTP status when there was one. 4xx (except 408/429) means the request was definitely not applied. */
  constructor(
    message = "The server did not accept the save.",
    public status?: number,
    /** The request field the server rejected, when it said (e.g. "slug"). */
    public field?: string,
    /** The server's error code (e.g. "repo_conflict"), when it said. */
    public code?: string,
    /** The whole error body, when there was one. */
    public data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SaveError";
  }
  get definitive(): boolean {
    return this.status !== undefined && this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}
export class NotFoundError extends Error {
  constructor(id: string) {
    super(`No document "${id}".`);
    this.name = "NotFoundError";
  }
}

export interface StudioApi {
  listDocuments(q?: ListQuery): Promise<DocSummary[]>;
  getDocument(id: string): Promise<StudioDocument>;
  createDocument(collection: Collection): Promise<StudioDocument>;
  /** `urgent`: the page is going away; send with fetch keepalive when the body is small enough. */
  saveDraft(id: string, req: SaveRequest, opts?: { urgent?: boolean }): Promise<SaveResult>;
  listRevisions(id: string): Promise<RevisionMeta[]>;
  getRevision(id: string, revisionId: string): Promise<Revision>;
  restoreRevision(id: string, revisionId: string, baseVersion: number): Promise<StudioDocument>;
  publishPlan(id: string): Promise<PublishPlan>;
  /** Make the reviewed version public: recorded in the studio, then the site rebuilds. */
  publish(id: string, onStep?: (s: PublishStep) => void): Promise<PublishResult>;
  /** Take the document off the public site (the site rebuilds without it). The draft stays. */
  unpublish(id: string, onStep?: (s: PublishStep) => void): Promise<PublishResult>;
  /** Start a site rebuild again (after one could not be started). */
  rebuildSite(): Promise<Rebuild>;
  /**
   * Delete a document and all its history, for good. `version` is the version the author saw: if it
   * was saved since, nothing is deleted (SaveError, code "changed"). Resolves once the document is
   * gone (also when it already was); for a document that was public, with the site rebuild that
   * takes its page down.
   */
  deleteDocument(id: string, version: number): Promise<{ rebuild: Rebuild | null }>;
  /** Rebuild status of a publish, when the backend can read it; null otherwise. */
  deployStatus(publishId: string): Promise<DeployStatus | null>;

  listMedia(): Promise<MediaItem[]>;
  /** Process the image in the browser (orientation, derivatives, metadata removed), then upload it. */
  uploadMedia(file: File | Blob, meta?: MediaMeta, onProgress?: (p: UploadProgress) => void): Promise<MediaItem>;
  updateMedia(id: string, meta: MediaMeta): Promise<MediaItem>;
  /** Throws MediaInUseError when the image is used; pass force to delete one only drafts use. */
  deleteMedia(id: string, force?: boolean): Promise<void>;
}

/** What the views use: the API plus synchronous resolvers for previews and validation. */
export interface StudioClient extends StudioApi {
  readonly kind: "http" | "fake";
  resolvers(): Resolvers;
  /** Where the browser can load a Markdown image URL (`/media/<id>/<name>` → the private API). */
  mediaSrc(url: string): string;
  /** Where a full backup can be downloaded, if the backend offers one. */
  exportUrl?(format: "json" | "markdown"): string;
}
