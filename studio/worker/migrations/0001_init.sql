-- Survey Studio D1 schema, v1.
--
-- Storage model: full snapshots, not deltas (see studio/docs/PERSISTENCE.md).
--   * documents holds one row per document with its current working draft (the head).
--   * revisions is append-only history: every row is an immutable full snapshot.
--     Rows are never UPDATEd. The only DELETEs are autosave coalescing/thinning, which never
--     touch the head, a named checkpoint, a publish, a restore, an import or a create.
--
-- No FTS5 or other virtual tables (they break `wrangler d1 export` re-import); search is LIKE.
-- No FOREIGN KEY constraints: `d1 export` dumps tables in an order a re-import must accept, and
-- the Worker is the only writer. Integrity rules are enforced in src/store.ts and tested.

CREATE TABLE documents (
  id              TEXT PRIMARY KEY,
  collection      TEXT NOT NULL CHECK (collection IN ('notes', 'projects', 'workbench', 'pages')),
  slug            TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 80),
  -- The working draft: always equal to the source of the head revision.
  source          TEXT NOT NULL,
  content_hash    TEXT NOT NULL,             -- sha-256 hex of source (UTF-8)
  version         INTEGER NOT NULL CHECK (version >= 1),
  head_revision_id TEXT NOT NULL,
  -- Idempotent retries: the client save id that produced the current version, if any.
  last_save_id    TEXT,
  -- Derived from the frontmatter at write time, for the library list (never trusted for content).
  title           TEXT NOT NULL DEFAULT '',
  description     TEXT NOT NULL DEFAULT '',
  tags            TEXT NOT NULL DEFAULT '[]', -- JSON array of strings
  words           INTEGER NOT NULL DEFAULT 0,
  -- The public copy: an immutable revision of kind 'publish' or 'import'.
  published_revision_id TEXT,
  published_hash  TEXT,
  published_at    TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX documents_collection_slug ON documents (collection, slug);

CREATE TABLE revisions (
  id            TEXT PRIMARY KEY,
  doc_id        TEXT NOT NULL,
  version       INTEGER NOT NULL,            -- the document version this snapshot became
  kind          TEXT NOT NULL CHECK (kind IN ('create', 'autosave', 'checkpoint', 'restore', 'publish', 'import')),
  label         TEXT,                        -- checkpoint name or restore note
  source        TEXT NOT NULL,
  content_hash  TEXT NOT NULL,
  words         INTEGER NOT NULL DEFAULT 0,
  parent_id     TEXT,                        -- the revision this one was written on top of
  restored_from TEXT,                        -- for kind 'restore'
  client_id     TEXT,                        -- the editor tab that wrote it (autosave coalescing)
  window_start  TEXT NOT NULL,               -- start of this autosave's coalescing window
  created_at    TEXT NOT NULL
);
CREATE INDEX revisions_doc_created ON revisions (doc_id, created_at);
