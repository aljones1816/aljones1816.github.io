# Persistence (Phase C)

How Survey Studio stores writing, saves it, recovers it after failures and keeps its history.
Code: `studio/worker/` (API, D1 schema), `studio/app/src/api/http.ts` (client),
`studio/app/src/lib/{save,journal,idb,recovery,tabs}.ts` (autosave, local journal, recovery,
tabs). Tests: `studio/worker/test/`, `studio/app/test/{save,recovery}.test.ts`,
`studio/app/scripts/e2e-persistence.cjs`.

## Running it locally

```sh
cd studio
cp worker/.dev.vars.example worker/.dev.vars   # localhost-only auth bypass (gitignored)
npm run seed -w @survey-studio/worker           # migrations + import src/content into local D1
npm run dev -w @survey-studio/worker            # wrangler dev on 127.0.0.1:8787
npm run dev:http -w @survey-studio/app          # Vite on :4175, /api proxied to :8787
```

`npm run dev -w @survey-studio/app` (no `:http`) still runs on the in-browser fake API.
`?api=http` / `?api=fake` switches in dev. Production builds use http.

Local D1 lives in `studio/worker/.wrangler/` (gitignored with `.dev.vars`). Drafts are never
written into the repository.

## Architecture

```
browser ── editor ── SaveController ──► IndexedDB journal   (every edit, ~400 ms)
                          │
                          └─► HttpApi ──► Worker /api/* ──► D1
                                           (auth → CSRF → validate → store)
```

* **Worker**: a hand-written router (`src/router.ts`), no framework. Per request: an auth check,
  JSON parsing with a size limit, validation, and one or two D1 round trips. The only CPU work
  is a SHA-256 of the source and a frontmatter read for library metadata (title, description,
  tags, word count). Measured in Node: ~1 ms for a 20 KB document and ~6 ms for a 1 MB one.
  Word counts above 200 KB use a single-pass estimate so the 1 MB case stays under 10 ms.
  Rendering, validation and the publish diff all run in the browser (`app/src/api/plan.ts`).
* **Auth** (`src/auth.ts`): fails closed. Every route returns 401 unless one of two things holds:
  * the request is local dev: `STUDIO_DEV_AUTH_BYPASS=1` is set (only in `.dev.vars`) AND the
    request URL's host is loopback AND any `CF-Connecting-IP` is loopback;
  * an `AccessVerifier` accepts the request. Phase C's verifier rejects everything; Phase F
    implements the Access JWT check behind the same interface.

  Identity headers sent by the client are ignored. Writes must be `application/json`, and a
  browser `Origin`, when present, must be the Worker's own origin.

## Data model (D1, `migrations/0001_init.sql`)

| table | row | notes |
|---|---|---|
| `documents` | one per document | `source` is the working draft (equal to the head revision). Also `version` (monotonic), `head_revision_id`, `last_save_id`, derived `title`/`description`/`tags`/`words`, `published_revision_id`/`published_hash`/`published_at`, timestamps. Unique on `(collection, slug)`. |
| `revisions` | immutable full snapshot | `version`, `kind` (create, autosave, checkpoint, restore, publish, import), `label` (checkpoint name or restore note), `source`, `content_hash`, `parent_id`, `restored_from`, `client_id` (the editor tab), `window_start`, `created_at`. |

Status is derived: `draft` (never published), `published` (draft hash = published hash),
`changed`.

There are no FTS5 or virtual tables, because they break `d1 export` re-import. Search uses
`instr(lower(…))` over the documents table.

There are no foreign keys. `d1 export` table order must re-import cleanly, and the Worker is
the only writer. The tests check the integrity rules instead.

### Why full snapshots, not deltas

Snapshots win against the D1 Free limits (100k rows written per day, 500 MB per database):

* **Rows written.** A save writes about 4–6 rows: the document update, the snapshot insert, one
  coalescing or thinning delete, and the index entries. Saves happen 1.5 s after typing stops,
  or at most every 8 s while typing. Continuous typing therefore costs at most ~450 saves an
  hour, about 2,700 rows. That is over 30 hours of nonstop typing a day before the cap.
  Deltas would not write fewer rows.
* **Storage.** Coalescing bounds snapshots to one per 10-minute window of writing. After a week,
  autosaves are thinned to one per day. A 20 KB article edited for two hours a day keeps ~12
  snapshots a day for a week (≈2 MB), then 20 KB a day: about 7 MB a year. A 1 MB document
  edited heavily is the worst case, roughly 400 MB a year. That is worth watching (see risks),
  but it is still a fraction of the limit.
* **Safety.** Every revision is complete on its own: restoring, exporting and diffing never
  replay a chain, and a damaged row damages one version, not every later one.

### Retention rules (enforced in SQL guards and tested)

1. Every save inserts a new snapshot and moves the head.
2. **Coalescing.** If the previous head is an unnamed autosave from the same tab (`client_id`),
   its window started under 10 minutes ago, and it is not the published revision, it is
   deleted in the same transaction. Each window therefore keeps the last text written in it.
   Autosaves from different tabs or devices are never coalesced. This is what keeps the "other
   version" in history after a conflict.
3. **Thinning.** When a new window starts, unnamed autosaves older than 7 days are deleted,
   except the last one of each UTC day.
4. Never deleted: the head, the published revision, and every `create`, `checkpoint`,
   `restore`, `publish` and `import` revision. Revisions are never updated.

## Save semantics (API)

`PUT /api/documents/:id/draft {source, baseVersion, saveId, clientId, checkpoint?, name?, slug?}`

1. **Replay.** If `saveId` equals the document's `last_save_id` and the content hash matches,
   the server answers with the current version (`replayed: true`) and writes nothing. A
   retried request whose first answer was lost therefore never duplicates a save or causes a
   false conflict. The same id with different content returns 422.
2. **Stale base.** If `baseVersion` is not the current version, the server returns **409**
   with `current: {version, savedAt, source, saveId, hash}`. It never overwrites.
3. An autosave with identical content and no rename writes nothing.
4. Otherwise one `db.batch` (a single transaction) runs:
   * `UPDATE … WHERE id = ? AND version = base`;
   * the snapshot `INSERT … WHERE head_revision_id = <fresh id>`;
   * the coalesce or thin `DELETE`, guarded the same way.

   If the conditional update loses a race, the statements after it do nothing and the request
   gets a 409.

Restore (`POST …/revisions/:rid/restore {baseVersion}`) adds a `restore` revision with the old
content on top. Publish (`POST …/publish {baseVersion}`) adds an immutable `publish` snapshot and
points the public copy at it. Phase E will add the GitHub commit before this step.

## Client: autosave and recovery state machine

```
            edit                     idle 1.5 s / max 8 s
 saved ───────────► unsaved ───────────────────────────► saving
   ▲                  ▲  │ (edit while saving → stays unsaved)│
   │                  │  └────────────────────────────────────┤
   │ ack of exactly   │ ack of older text                     │
   └── the on-screen ─┴───────────────────────────────────────┤
       text                                                   ├─ network error/timeout ─► offline ─┐
                                                              ├─ 5xx / 502 / 401 ───────► failed ──┤ backoff 1–30 s,
                                                              │                                    │ `online` event,
                                                              │                                    │ Retry ─► saving
                                                              └─ 409 ───────────────────► conflict
                                         conflict ── Keep mine ──► saving (checkpoint "Kept after a conflict",
                                                                    on top of theirs)
                                         conflict ── Use the other version ──► saved (theirs)
```

* **Journal first.** Every edit is written to IndexedDB about 400 ms later. Each save writes the
  text first, then sends it. A journal entry is `{docId, baseVersion, source, updatedAt,
  pendingSaveId}`.
* **Saved means saved.** "Saved" appears only when the server acknowledged exactly the text in
  the editor. If you typed while a save was in flight, the state stays "Unsaved changes" and
  another save follows. A unit test checks this on every state change, across a random
  schedule of failures.
* **Indeterminate requests.** After a network error or a 5xx, the server may or may not have
  applied the save, so the request stays pending. The next attempt re-sends it with the
  **same** save id before sending anything newer. A deterministic 4xx (413, 422) drops it.
* **Clearing the journal.** An entry is cleared only by a compare-and-delete after a confirmed
  save of that exact text. If newer text was written, the entry's base moves to the new version
  instead.
* **Flushing.** On `visibilitychange` (hidden) and `pagehide`, the controller journals and
  starts a save immediately. It never relies on unload events alone.
* **Opening a document**: `decideRecovery(journal, server)` (`lib/recovery.ts`).
  * No entry: nothing happens.
  * Same text as the server: the entry is cleared silently.
  * Base = server version: the editor offers **Restore / Compare / Discard**. The editor is
    read-only until you choose.
  * Base ≠ server version: the editor offers the same choices as a **conflict**, and never
    auto-applies. "Keep this device's copy" saves on top as a named version, so the server's
    text stays in history.
  * If the journal's `pendingSaveId` is the server's head save id, the server's newer version
    is this device's own lost save, so the entry is treated as a normal restore.
* **Offline opening.** Each opened or saved document is cached in IndexedDB. If the API is
  unreachable, the editor opens the cached copy with a notice, and recovery still works.

## Multiple tabs (the choice)

The first tab to open a document edits it. A second tab in the same browser learns this over
`BroadcastChannel` and becomes **read-only**, with a **Take over** action:

1. The taker asks the owner to step aside.
2. The owner saves, waits for its journal writes to finish, and becomes read-only.
3. The taker reloads the server copy and checks the journal.

If the owner does not answer within 4 s (crashed or frozen), the taker proceeds anyway. Ties go
to the lower tab id. When the owner closes, read-only tabs offer "Edit here".

This is a convenience layer, not the safety net. Two devices, two browser profiles, a browser
without `BroadcastChannel`, or any race in the handshake all fall through to the server's
optimistic concurrency. A stale save gets a 409 and the conflict UI, never a silent overwrite.
End-to-end scenario 5 tests exactly that.

## Known gaps

* Phase F must implement `accessJwtVerifier`. Until then a deployed Worker answers 401 to
  everything, which is the intended fail-closed behaviour.
* There is no rate limiting. The design relies on Access plus the D1 daily caps.
* "Use the other version" discards this tab's unsaved text after a confirmation. That text is
  not kept anywhere.
* Read-only tabs block typing in the canvas and frontmatter edits from the inspector. Media and
  publish flows (Phase E) will need the same guard.
* The document cache keeps every opened document indefinitely. There is no cleanup yet, and it
  is per browser profile.
