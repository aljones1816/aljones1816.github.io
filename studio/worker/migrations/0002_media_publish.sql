-- Survey Studio D1 schema, v2: media library and publishing to GitHub (Phase E).
-- See studio/docs/PUBLISHING.md. Same rules as 0001: no virtual tables, no foreign keys.

-- Which studio media each document refers to (JSON arrays of media ids, derived from the source at
-- write time like title and tags), for the working draft and for the published copy. They power the
-- media library's usage list and safe delete without scanning every document's text.
ALTER TABLE documents ADD COLUMN media_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE documents ADD COLUMN published_media TEXT NOT NULL DEFAULT '[]';
-- The last publish: the commit on GitHub and the repository path it wrote.
ALTER TABLE documents ADD COLUMN published_commit TEXT;
ALTER TABLE documents ADD COLUMN published_path TEXT;

-- One row per uploaded image. Bytes live in R2 (binding MEDIA):
--   media/<id>/orig        the original, private, never published by default
--   media/<id>/<w>.<ext>   EXIF-free derivatives made in the browser
CREATE TABLE media (
  id             TEXT PRIMARY KEY CHECK (length(id) = 16), -- first 16 hex of sha-256(original)
  original_name  TEXT NOT NULL,
  original_type  TEXT NOT NULL,
  original_bytes INTEGER NOT NULL,
  width          INTEGER NOT NULL,
  height         INTEGER NOT NULL,
  alt            TEXT NOT NULL DEFAULT '',
  caption        TEXT NOT NULL DEFAULT '',
  credit         TEXT NOT NULL DEFAULT '',
  -- JSON [{name, width, height, type, bytes, gitSha, uploaded}]: the derivatives.
  files          TEXT NOT NULL DEFAULT '[]',
  original_uploaded INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL CHECK (status IN ('uploading', 'ready')),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX media_created ON media (created_at);

-- One row per publish or unpublish attempt, keyed by the client's publish id (idempotency).
-- `snapshot` is the exact Markdown being published, frozen when the attempt was prepared; `plan` is
-- the JSON list of repository writes and deletes. Both stay private in D1.
CREATE TABLE publish_jobs (
  id           TEXT PRIMARY KEY,
  doc_id       TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('publish', 'unpublish')),
  base_version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  snapshot     TEXT NOT NULL,
  path         TEXT NOT NULL,
  plan         TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('prepared', 'recorded', 'failed')),
  commit_sha   TEXT,
  revision_id  TEXT,
  error        TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX publish_jobs_doc ON publish_jobs (doc_id, created_at);

-- What the studio has written to the public repository, path by path (git blob sha), so a later
-- publish can skip blobs GitHub already has and can tell when a file was changed outside the studio.
CREATE TABLE published_files (
  path       TEXT PRIMARY KEY,
  git_sha    TEXT NOT NULL,
  doc_id     TEXT,
  commit_sha TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX published_files_sha ON published_files (git_sha);
