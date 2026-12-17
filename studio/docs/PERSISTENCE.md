# Persistence (Phase C)

How Survey Studio stores writing, saves it, recovers it after failures and keeps its history.
Code: `studio/worker/` (API, D1 schema), `studio/app/src/api/http.ts` (client),
`studio/app/src/lib/{save,journal,idb,recovery,tabs}.ts` (autosave, local journal, recovery,
tabs). Tests: `studio/worker/test/`, `studio/app/test/{save,recovery,review}.test.ts`,
`studio/app/scripts/e2e-persistence.cjs`. The fixes for the Phase C review
(`REVIEW_PHASE_C.md`) are covered by `worker/test/review.test.ts`, `app/test/review.test.ts` and
the reviewer's own suite in `studio/review/`.

## Running it locally

```sh
cd studio
npm run seed -w @survey-studio/worker           # migrations + import src/content into local D1
npm run dev                                     # wrangler dev on 127.0.0.1:8787 + Vite on 127.0.0.1:4175,
                                                # with a fresh dev token for this run; Ctrl+C stops both
```

To start the two separately (`npm run dev -w @survey-studio/worker`, then
`npm run dev:http -w @survey-studio/app`), copy `worker/.dev.vars.example` to `worker/.dev.vars`
(gitignored) and put a random token in it (`openssl rand -hex 24`). Both processes read it.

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
  * the request is local dev. All of these must hold:
    * `STUDIO_DEV_AUTH_BYPASS=1` is set (only in `.dev.vars` or `--var`, never deployed);
    * `STUDIO_DEV_TOKEN` (24+ characters) is set, and the request carries it in
      `X-Studio-Dev-Token`;
    * the URL host is loopback;
    * there are no forwarding headers (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`,
      `X-Forwarded-Host`), and any `CF-Connecting-IP` is loopback.

    The token is what proves the client is on this computer. `wrangler dev` cannot report the
    real socket peer: it copies a client-sent `CF-Connecting-IP` through, and `request.cf` is a
    canned mock. So Host and IP checks alone are spoofable from the LAN (review finding I8). Only
    the Vite dev proxy knows the token, and it adds it only for requests whose socket peer is
    loopback. It also refuses `/api` with 403 to any non-loopback client, so `vite --host` never
    exposes drafts;
  * the Access JWT verifier accepts the request (Phase F): `Cf-Access-Jwt-Assertion` signed RS256
    by a key in the team's JWKS, `iss` the team domain, `aud` the application's AUD tag, inside
    its time window, `email` equal to `ALLOWED_EMAIL`. Fail closed on any missing config. The
    dev bypass is also off whenever any Access setting is present. Details and tests:
    `worker/src/auth.ts`, `worker/test/auth.test.ts`, `docs/DEPLOY.md`.

  Identity headers sent by the client are ignored. Cross-site requests (`Sec-Fetch-Site:
  cross-site` or `same-site`) are refused. Every write needs a browser `Origin` equal to the
  Worker's own origin (a missing `Origin` is refused since Phase F), and writes with a body must
  be `application/json` (uploads: the image type).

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

### Trying the studio on an iPhone or iPad

Do **not** run `vite --host` or `wrangler dev --ip 0.0.0.0` for this. The dev bypass is for this
computer only. With `--host`, the phone gets the page, but every `/api` request gets 403 from the
proxy, by design. To try it on a phone:

* **Recommended:** use the deployed studio (`studio.alanjones.dev`, behind Cloudflare Access) and
  sign in on the phone like on any other device. There are no preview deployments: preview URLs
  are disabled on purpose (`docs/DEPLOY.md`).
* **Or:** run a Cloudflare Tunnel (`cloudflared tunnel`) to the local Vite server, with an
  Access application in front of the tunnel hostname. Access then authenticates the phone, and the
  Worker needs `TEAM_DOMAIN`, `POLICY_AUD` and `ALLOWED_EMAIL` for that Access application (and
  then refuses the dev bypass). Nothing reaches drafts without real authentication.

Never put the dev token on the phone, in a URL, or in a shared `.dev.vars`.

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
   `restore`, `publish` and `import` revision.
5. **Kept autosaves.** An autosave that matters beyond its window is given a label, and labelled
   revisions are never coalesced or thinned (review finding I6):
   * the head shown as "the other version" in any 409 ("Other version in a conflict");
   * the previous head when a different tab or device saves a named version on top of it, as in
     conflict "keep mine", recovery or take-over ("Other tab or device, before a saved version");
   * the version a restore replaced ("Before a restore");
   * the version before a large deletion: more than 300 characters and more than 30 % of the
     text ("Before a large deletion"). Such a save also starts a new window (M9).

   Apart from setting this label, revisions are never updated.

### Deleting a document

The one exception to the rules above is deleting a whole document: Details → **Delete draft…** in
the editor, after a confirmation. `DELETE /api/documents/:id?version=N` removes the document row
and every revision of it in one transaction, for good (`store.deleteDocument`). Take an export
first if you might want it back. It is refused, deleting nothing, when:

* the document is on the public site (409 `published`): unpublish it first, so a studio delete never
  leaves a public page with no document behind it;
* `version` is not the current version (409 `changed`): text was saved since, in another tab or device;
* a publish of it was prepared in the last ten minutes (409 `publishing`): it may still be committing.
  Older, abandoned publish jobs are marked `failed` by the delete, and the commit step refuses a
  job whose document no longer exists.

The editor stops autosaving first and waits for a save already on its way, so the version it sends
is final; on success it also forgets the document's journal entries and cached copy on this device.

## Save semantics (API)

`PUT /api/documents/:id/draft {source, baseVersion, saveId, clientId, checkpoint?, name?, slug?}`

1. **Replay.** If `saveId` equals the document's `last_save_id` and the content hash matches,
   the server answers with the current version (`replayed: true`) and writes nothing. A
   retried request whose first answer was lost therefore never duplicates a save or causes a
   false conflict. The same id with different content returns 422.
2. **Stale base.** If `baseVersion` is not the current version, the server returns **409**
   with `current: {version, savedAt, source, saveId, hash}`. It never overwrites.
3. An autosave with identical content and no rename writes nothing. This also holds on a
   **stale** base: if the server already holds exactly this text (for example a retry after a
   publish cleared `last_save_id`), it answers with the current version instead of a 409 (M3).
4. Otherwise one `db.batch` (a single transaction) runs:
   * `UPDATE … WHERE id = ? AND version = base`;
   * the snapshot `INSERT … WHERE head_revision_id = <fresh id>`;
   * the coalesce or thin `DELETE`, guarded the same way.

   If the conditional update loses a race, the statements after it do nothing and the request
   gets a 409.

Inputs: a source with an unpaired UTF-16 surrogate is refused with 400 (D1 would store U+FFFD,
and the client would show "Saved" for text the server does not hold, M4). Request bodies are
read as a stream with a running byte count (M8). Lists are capped (2,000 documents, 1,000
revisions) and report the full count in `X-Studio-Total`; the UI says when a list is cut (M7).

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
                                         conflict ── Use the other version ──► saving (mine as checkpoint
                                                     "Set aside in a conflict", then theirs as
                                                     checkpoint "Used the other version") ──► saved
```

* **Journal first.** The first edit after a pause is written to IndexedDB at once. While typing
  continues it is written at least every 1.5 s, and again 400 ms after typing stops (M1). Each
  save writes the text first, then sends it. A journal entry is `{docId, tabId, baseVersion,
  source, updatedAt, pendingSaveId}`. There is **one entry per tab** (key `[docId, tabId]`,
  IndexedDB schema v2; v1 entries are migrated as tab `legacy`), so tabs never overwrite or
  re-base each other's unsaved text (I3).
* **Honest about the local copy (I1).** If IndexedDB is missing or blocked, the store is
  memory-only (`durable: false`). If a write fails (quota), every save state carries
  `local: "failing"`. In both cases the editor shows a persistent "This browser is not keeping a
  local copy" banner, and no message (offline, failed, cached copy, leave confirmation, expired
  session) says "kept on this device". The app also asks for persistent storage
  (`navigator.storage.persist()`).
* **Saved means saved.** "Saved" appears only when the server acknowledged exactly the text in
  the editor. If you typed while a save was in flight, the state stays "Unsaved changes" and
  another save follows. A unit test checks this on every state change, across a random
  schedule of failures.
* **Indeterminate requests.** After a network error or a 5xx, the server may or may not have
  applied the save, so the request stays pending. The next attempt re-sends it with the
  **same** save id before sending anything newer. A deterministic 4xx (413, 422) drops it.
* **Clearing the journal.** An entry is cleared only by a compare-and-delete after a confirmed
  save of that exact text. If newer text was written, the entry's base moves to the new version
  instead. A tab only ever clears or re-bases its own entry.
* **Slug.** Only a slug that passes the slug rule is sent, so a half-typed one never blocks
  saving the text (I9). A slug the server refuses (taken) is shown on the field, and the text is
  saved without it. "Saved" requires the server to hold the slug in the field. `doc.slug` is
  set from the slug the acknowledged request carried, not from the field (I4).
* **409s that are not conflicts.** If the 409's current copy is exactly the text being saved,
  or its head save id is one this tab (or the journal entry it recovered) sent, the client
  rebases silently (M3). A 2xx that is not a save result is never taken as an acknowledgement.
* **Flushing.** On `visibilitychange` (hidden) and `pagehide`, the controller journals and
  sends the unsaved text immediately, without waiting for the journal write, using
  `fetch(..., {keepalive: true})` when the body is under about 60 KB (M2). It never relies on
  unload events alone. `pause()` (read-only, step-down) journals the editor's text before it
  stops the timers (I7).
* **Read-only while a request runs (M6).** The editor is read-only during a restore and during
  "Use the other version", and a taking-over tab is read-only until it owns the document.
* **Opening a document**: `planRecovery(entries, server, thisTab)` (`lib/recovery.ts`) looks at
  every entry for the document except this tab's own. It clears those the server already has
  and offers the newest of the rest, one at a time. Each entry is judged by
  `decideRecovery(entry, server)`:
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

The first tab to open a document edits it. Ownership is a **Web Lock**
(`navigator.locks.request("survey-studio:doc:<id>", {ifAvailable: true})`) held for as long as
the tab edits the document (I2). The browser grants it to exactly one tab, releases it when a
tab closes or crashes, and keeps it through freezing. A tab that finds the lock taken waits up to
a second (the holder may be a tab that is closing or reloading), then becomes **read-only** with
a **Take over** action, and queues for the lock.

1. The taker asks the owner to step aside over `BroadcastChannel`.
2. The owner tries to save (up to 3 s) and journals the editor's text, becomes read-only, and
   releases the lock. Its banner says whether its changes were saved. If they were not, it says
   where they are: kept on this device and offered in the other tab, or, without local storage,
   only in this tab (I7).
3. The taker gets the lock, reloads the server copy, and is offered the owner's unsaved journal
   entry, if there is one.

If the owner does not let go within 4 s (frozen or hung), the taker **steals** the lock. The old
owner's lock request then rejects, and it steps down and says so. Ownership is re-checked on
`pageshow` from the back/forward cache and on `resume`. When the owner closes, a read-only tab is
granted the lock and offers "Edit here".

Without Web Locks, a `BroadcastChannel` handshake stands in. A tab that is still deciding
answers other tabs' "who" with its own claim, and the earlier claim wins.

This is a convenience layer, not the safety net. Two devices, two browser profiles, or any gap
in the protocol all fall through to the server's optimistic concurrency. A stale save gets a 409
and the conflict UI, never a silent overwrite. End-to-end scenario 5 tests exactly that.

## Known gaps

* Rate limiting is per isolate only (publish and upload routes; `worker/src/limits.ts`). The
  design relies on Access plus the D1 daily caps; see `docs/DEPLOY.md`, "Rate limiting".
* "Use the other version" needs the studio to be reachable, because it saves this tab's text as
  a named version first. Offline it changes nothing and says so.
* The JSON export now says which revision is the head and which is published
  (`headRevisionId`, `publishedRevisionId`), but there is still no import script.
* Read-only tabs block typing in the canvas and frontmatter edits from the inspector. Media and
  publish flows (Phase E) will need the same guard.
* The document cache keeps every opened document indefinitely. There is no cleanup yet, and it
  is per browser profile.
