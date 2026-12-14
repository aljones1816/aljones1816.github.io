# Backups

Spec §21 asks for backups that are independent of the provider. Nothing here has been
provisioned. The private backup repository and its workflow are **not** created yet; creating
them needs Alan's approval and a Cloudflare API token (see `docs/INFRA_RESEARCH.md` §2.7).

## What can be exported

| Source | What you get | Restore path |
|---|---|---|
| `wrangler d1 export alanjones-studio --remote --output=db.sql` | The whole database: documents, every revision, migration state. | `wrangler d1 execute alanjones-studio --remote --file=db.sql` into an empty database. |
| `GET /api/export?format=json&revisions=1` | Every document (draft and published source, metadata, `headRevisionId`, `publishedRevisionId`, `publishedHash`) and every revision, as JSON. | Re-import through the API (a future import script), or read it directly. |
| `GET /api/export?format=markdown` | A `.tar` file with `drafts/<collection>/<slug>.md`, `published/<collection>/<slug>.md` and `manifest.json`. | Readable without the studio. It is plain Markdown in the documented format (`FORMAT.md`). |

The schema is designed so the SQL dump round-trips. It has no FTS5 or other virtual tables
(their dumps need `--compatibility sqlite3_cli_only` and cannot be re-imported into D1) and no
foreign keys, so insert order does not matter. This has been checked locally:

1. Seed the local D1.
2. Run `wrangler d1 export alanjones-studio --local`.
3. Run `wrangler d1 execute --local --file` into an empty database.

The result had the same documents, revisions, migration row and total bytes of revision
source.

The Worker endpoints are for on-demand downloads (Settings → Backups). The nightly backup uses
`d1 export`, not the endpoint, for two reasons:

* the export runs outside the Worker's 10 ms CPU budget;
* serializing all history as JSON would not fit in that budget once the history grows.

## Nightly backup (planned, not set up)

A scheduled GitHub Actions workflow in a **separate private repository** (for example
`aljones1816/studio-backups`). It must never run in, or push to, this public repository.

1. `npx wrangler d1 export alanjones-studio --remote --output=backup/db.sql`. This needs a Cloudflare API
   token with D1 permission, stored as a secret in the private repo only. Try the Read
   permission first.
2. Build the Markdown archive from the dump. Start from an empty local D1 and run
   `wrangler d1 execute --local --file backup/db.sql`. Then use the Worker's export route
   locally (`wrangler dev` with the dev bypass and a throwaway `STUDIO_DEV_TOKEN`, or a small script over the same
   queries) to produce `backup/markdown/`. A backup is then readable without D1.
3. Media (Phase E): run `rclone copy` with a read-only R2 token.
4. Optionally encrypt the backup with `age`.
5. Commit to the private repo.

At one 2–3 minute run a day, this stays well inside the free Actions minutes for private repos.

**Restore drill (quarterly):**

1. Restore `db.sql` into a local D1 (`wrangler d1 execute alanjones-studio --local --file db.sql`).
2. Run `wrangler dev`.
3. Open the studio against it and spot-check a few documents and their histories.

D1 Time Travel (7 days on Free) is a quick undo, not the backup.

## Local development data

Local D1 state is in `studio/worker/.wrangler/`, and the root `.gitignore` excludes it along with
`.dev.vars`. `npm run export -w @survey-studio/worker` writes a local dump to
`studio/worker/.wrangler/backup.sql`, which is also ignored.
