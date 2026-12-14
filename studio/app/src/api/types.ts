/**
 * The studio's API contract. Phase B ships an in-memory/localStorage fake (fake.ts); Phase C
 * replaces it with the Worker API (D1/R2) behind the same interface.
 *
 * A document's `source` is the whole Markdown file (frontmatter + body), the canonical artifact
 * described in studio/docs/FORMAT.md. Everything else is derived from it or is server metadata.
 */
import type { Diagnostic } from "@survey-studio/render";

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
}

export interface SaveRequest {
  source: string;
  /** Version the client's edits are based on. A mismatch is a conflict, never a silent overwrite. */
  baseVersion: number;
  /** Ask the server to keep this save as a named revision checkpoint. */
  checkpoint?: RevisionReason;
  /** Rename the file (and so the public URL). */
  slug?: string;
}

export interface SaveResult {
  version: number;
  savedAt: string;
  status: DocStatus;
}

export type RevisionReason = "created" | "autosave" | "published" | "restored" | "mode-switch" | "imported";

export interface Revision {
  id: string;
  docId: string;
  version: number;
  createdAt: string;
  reason: RevisionReason;
  /** Optional human note, e.g. "Restored from 14 Dec, 09:12". */
  note?: string;
  words: number;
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

export type PublishStep = "validate" | "render" | "commit" | "deploy";

export interface PublishResult {
  url: string;
  commit: string;
  publishedAt: string;
}

export class ConflictError extends Error {
  constructor(public current: { version: number; savedAt: string; source: string }) {
    super("The document changed elsewhere since this copy was loaded.");
    this.name = "ConflictError";
  }
}
export class OfflineError extends Error {
  constructor() {
    super("The studio is offline.");
    this.name = "OfflineError";
  }
}
export class SaveError extends Error {
  constructor(message = "The server did not accept the save.") {
    super(message);
    this.name = "SaveError";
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
  saveDraft(id: string, req: SaveRequest): Promise<SaveResult>;
  listRevisions(id: string): Promise<Revision[]>;
  restoreRevision(id: string, revisionId: string, baseVersion: number): Promise<StudioDocument>;
  publishPlan(id: string): Promise<PublishPlan>;
  publish(id: string, onStep?: (s: PublishStep) => void): Promise<PublishResult>;
}
