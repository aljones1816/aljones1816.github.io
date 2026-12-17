-- Survey Studio D1 schema, v3: the studio is where the public site's content lives.
-- See studio/docs/PUBLISHING.md. Publishing records the public revision here and starts the site's
-- deploy workflow; the site build reads published revisions, these redirects and the media they use
-- (scripts/content.mjs). The studio no longer commits to the repository, so published_files and
-- documents.published_commit are no longer written (kept: dropping data is not worth the risk).

-- Old URL → new URL, written when a published document is renamed and published again. Keys have no
-- trailing slash (Astro's `redirects` config); targets are the new page's path with one.
CREATE TABLE redirects (
  from_path  TEXT PRIMARY KEY,
  to_path    TEXT NOT NULL,
  created_at TEXT NOT NULL
);
