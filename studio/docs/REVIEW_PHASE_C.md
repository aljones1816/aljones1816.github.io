# Phase C persistence review (adversarial)

Reviewed commit `6411f54` on `claude/vigilant-lamport-f820gz` against `docs/STUDIO_SPEC.md` §4.2,
§12, §13, §19 and §21. I did not trust the existing tests or `PERSISTENCE.md`. Every finding below
was reproduced on the real stack (`wrangler dev` + local D1 + Vite + Chromium) or against the
real modules, and every one has a failing test or script. Production code was not changed.

## How to reproduce

```sh
cd studio
npx vitest run --config review/vitest.config.ts     # server + client review tests (BUG tests fail)
node review/e2e-review.cjs /tmp/review-e2e          # real stack, ports 18787/14175, stops its servers
bash review/dev-bypass-lan.sh                       # dev auth bypass from the LAN, ports 18999/18998
```

`studio/review/` is not part of `npm test`, so the suite stays green. A test named `BUG` fails on
6411f54 and should pass once the finding is fixed. A test named `SOUND` passes and records a
property I verified independently. `PROBE` records observed behaviour.

## Summary

The core single-tab save path holds up: serialized requests, resend-before-newer with the same
save id, server replay, the guarded D1 batch, and compare-and-delete on the journal. I found no
way to make the server silently overwrite newer content, and I found no false "Saved" for body
text while IndexedDB works.

The weak points are around that core:

* the local safety net can be absent while the UI promises it exists;
* the tab handshake lets two editors exist at once, and they share one journal entry;
* one metadata race (slug) produces a false "Saved";
* two conflict paths drop text that the UI says is kept.

**No blockers. Nine important findings and nine minor ones.** I'd fix I1–I4 before Alan relies
on the studio for real writing.

---

## Important

### I1. With IndexedDB unavailable or failing, the UI promises "kept on this device" and the text is lost

`localStore()` silently falls back to `MemoryStore` when IndexedDB is missing or throws. Nothing
reads `store.durable`. `SaveController.journal()` swallows every write error, including
`QuotaExceededError`. The UI still says:

* "Your studio session has expired. Sign in again; your changes are kept on this device." (from
  `AuthError`)
* the leave guard: "They are kept on this device and will be offered when you open this document
  again."

Auth expiry is routine once Access is on (Phase F), and quota errors are common on a nearly full
iPhone.

* Repro: `e2e-review.cjs`, scenarios "IndexedDB unavailable + expired session" and "IndexedDB
  writes fail (quota)". The banner text is captured, then a reload or reopen shows the paragraph
  gone with no recovery offered. Unit test: `client.review.test.ts`, "a journal write failure …
  is swallowed".
* Fix:
  * Make the journal's health part of the save state, e.g. `localSafe: boolean`, set false on any
    failed `put` and on a non-durable store.
  * When it is false, show a persistent warning ("This browser is not keeping a local copy") and
    never say "kept on this device".
  * Let `journal()` report its rejection to the controller instead of `catch(() => undefined)`.
  * Consider `navigator.storage.persist()` and an `estimate()` check at startup.

### I2. Two tabs opened at the same moment can both become editors

`TabLock.acquire()` posts `who` and waits 250 ms. A tab that is still `idle` records the asker as a
rival but never answers. So if A's `who` goes out before B's page is listening, A wins its own
tie-break (lower id), and B never hears of A. Both are owners and both are editable. This also
happens when an owner is frozen or in the bfcache and misses `who`, or when a take-over times out
(4 s) and the old owner resumes later: nothing re-checks on `pageshow` or `resume`.

* Repro:
  * Chromium: `e2e-review.cjs`, "two tabs opened at the same moment". I saw both tabs editable in
    1 of 3 rounds.
  * Deterministic: `client.review.test.ts`, "two tabs opening the same document within the 250 ms
    acquire window …" gives `['owner','owner']`.
* Impact: the server's 409 still protects the server copy, but see I3, and the loser is pushed into
  the conflict UI (see I5).
* Fix: use the Web Locks API, `navigator.locks.request("doc:"+id, {ifAvailable: true}, …)`, held
  for the editor's lifetime. It is per origin, is released on crash, and survives freezing. Keep
  BroadcastChannel only to ask the holder to step down. Without Web Locks, have an `idle` tab
  answer `who` with its own claim, and re-run `acquire()` on `pageshow` (persisted) and `resume`.

### I3. The journal is one entry per document, shared by every tab, and it is clobbered or mislabelled

The key is `docId` only. With two live editors (I2), this happens:

* **Clobber.** B is offline, B's text is only in the journal, and B's tab crashes or closes. A then
  saves. `save()` journals A's text over B's entry, and the ack deletes it. B's paragraph is gone.
* **Mislabel.** A's ack runs `store.rebase(A's text, v2)`. That moves B's entry, which was written
  on v1, to base v2 and clears `pendingSaveId`. `decideRecovery` then calls it a plain **restore**
  instead of a **conflict**. Choosing Restore replaces A's paragraph in the working draft without
  the conflict wording. A's version survives only in history.
* Repro: `client.review.test.ts`, the two tests under "one journal entry per document".
* Fix:
  * Key journal entries by `(docId, tabId)` and keep every entry until it is resolved.
  * On open, consider all entries for the document. Treat entries that are not this tab's own as
    conflicts.
  * Have `rebase` and `clearIfSaved` touch only the calling tab's entry.

### I4. A slug edited while a save is in flight shows "Saved" with a slug the server never got

In `editor.ts` `onSaved`, `doc = { ...doc, slug, … }` copies the *current* `slug` variable, not the
slug that request carried. Typing more of the slug while the request is in flight makes
`extra()` return `{}`. The follow-up save takes the "nothing to send" path and shows "Saved". The
server still has the old slug, which is the URL a later publish will use. This breaks spec §4.2
("never indicate saved before persistence has been confirmed").

* Repro: `e2e-review.cjs`, "slug edited while a save is in flight". The UI shows "Saved" with slug
  `review-slug-final` while the server has `review-slug`.
* Fix: pass the acknowledged request's slug to `onSaved` and set `doc.slug` from it, as is already
  done for `source: req.source`. Better, make `lastSavedSlug` part of the controller's "what the
  server holds" state, next to `lastSaved`.

### I5. "Use the other version" destroys this tab's text: no revision, no journal entry

`resolve("theirs")` replaces the editor text and `store.remove(docId)`s the journal. The confirm
dialog warns about this, and `PERSISTENCE.md` lists it as a known gap. It still contradicts §2/§12
("the author should never lose work"), and I5 is reachable by accident through I2 and M3.

* Repro: `client.review.test.ts`, "'Use the other version' keeps no copy of this tab's text
  anywhere".
* Fix: before adopting theirs, save mine as a checkpoint ("Discarded in a conflict", on top of
  theirs, then the head moves back to theirs), or keep it as a named local-only entry. The cheap
  version is a `restore` of theirs on top of a checkpoint of mine. Both stay in history.

### I6. The conflict's "other version" is thinned away after 7 days, despite the promise

`PERSISTENCE.md` and the recovery banner say the server's text "stays in history". After "Keep
mine", the other device's text exists only as an unnamed autosave. If any later autosave lands the
same UTC day, the thinning `DELETE` removes it once it is 7 days old.

* Repro: `server.review.test.ts`, "the other device's version kept 'in history' after a conflict is
  thinned away after 7 days".
* Fix: when a save is written on top of a different `client_id`'s autosave (the conflict, takeover
  and recovery paths), label that previous head ("Other version before conflict") so it is never
  thinned. Or exclude from thinning any autosave whose child revision has a different `client_id`.

### I7. Take-over while the owner's saves fail: the owner is told "Your changes here were saved first"

`stepDown()` waits at most 3 s for `save.save()` and ignores the result. It then calls
`setReadOnly(true)`, and `pause()` cancels the retry timer and any scheduled journal write. The
`tab-lost` banner claims success unconditionally. The taker is offered recovery from the shared
journal (good), but the old owner shows a false statement and holds text it will never retry.
Keystrokes typed in the owner in the last 400 ms are neither journaled nor saved: `pause()` does
not flush, as shown by the unit test "pause() … cancels a scheduled journal write".

* Repro: `e2e-review.cjs`, "take-over while the owner's saves fail", which captures the banner text
  and the server copy. Unit test: `client.review.test.ts`, "pause() …".
* Fix:
  * Have `stepDown` resolve with the save result and choose the banner from it ("not saved yet:
    the other tab will offer to recover them").
  * Make `pause()` call `flushLocal()` before clearing timers.

### I8. The dev auth bypass is reachable from the LAN

`isDevBypass` requires a loopback host *and* a loopback `CF-Connecting-IP` when one is present. But
`wrangler dev` lets a client-supplied `CF-Connecting-IP` replace the real peer address, and the
URL host is just the `Host` header. Two consequences:

* With `wrangler dev --ip 0.0.0.0`, a LAN client sending `Host: localhost` and
  `CF-Connecting-IP: 127.0.0.1` gets `/api/export` with every draft.
* With `vite --host`, which is the obvious way to try the studio on the iPhone and iPad (§22), the
  proxy rewrites Host to `127.0.0.1:8787` and connects from loopback. Any LAN client gets every
  draft with no special headers.

The npm scripts bind to 127.0.0.1, so the default setup is safe. DNS rebinding is blocked (Vite's
host check returns 403, and the Worker returns 401 on a foreign Host).

* Repro: `bash studio/review/dev-bypass-lan.sh`. Rows 3 and 4 print 200.
* Fix:
  * Replace the IP and Host heuristic with a per-checkout secret. `.dev.vars` holds
    `STUDIO_DEV_TOKEN`, and the Vite proxy injects `X-Studio-Dev-Token` only for requests whose
    socket peer is loopback (a `configure` hook on the proxy).
  * Refuse to start the proxy with `--host` unless a separate "LAN preview" flag is set.
  * Document that a phone must go through a tunnel with Access, never `--host`.

### I9. An invalid slug while typing blocks *all* prose saves

The slug field calls `setSlug` on every keystroke, and every autosave sends it. An intermediate
value such as `my-` or `My` is a 400 `invalid`. That is definitive, so every retry fails until the
slug is valid. The status is honest ("Save failed") and the text is journaled, but body text stops
reaching the server for as long as the slug is half-typed. Reproduce by typing `my-` in the slug
field and editing the body.

* Fix: send a slug only when it passes `SLUG_RE` client-side. Better, save renames through their
  own request so a bad slug can never hold the prose hostage.

---

## Minor

* **M1. Continuous typing is not journaled until the first save.** The journal is a pure 400 ms
  debounce with no max-wait, so a crash during steady typing can lose up to `maxWait` (8 s), not
  "the last fraction of a second". Test: `client.review.test.ts`, "continuous typing is not
  journaled …". Fix: give the journal a max-wait of about 1–2 s.
* **M2. pagehide flush does not survive a hard close.** In Chromium, closing the tab within the
  debounce without `beforeunload` lost the keystrokes: `e2e-review.cjs`, "PROBE pagehide flush",
  cases 1 and 2. With `beforeunload` accepted, or after 600 ms, they were recovered. The
  `beforeunload` prompt covers ordinary desktop closes. iOS often skips it, though
  `visibilitychange` helps there. Fix: journal synchronously-cheap on every edit (a max-wait as in
  M1), and send the flush save with `fetch(..., {keepalive: true})` when the body is under 64 KB.
* **M3. A 409 whose current copy equals the text being saved is shown as a conflict.** For example:
  a retry after another tab published identical content (publish nulls `last_save_id`), or the
  autosave after `onPublished` failed to refresh `save.version`. The UI then offers "Use the other
  version", which together with I5 drops anything typed since. Tests: `server.review.test.ts`,
  "retried save … becomes a 409 …", and `client.review.test.ts`, "a 409 whose current copy is
  exactly the text being saved …". Fix: in `failed()`, if `current.source === req.source` (or
  `current.hash` equals the request's hash), rebase silently. On the server, replay by hash when
  `last_save_id` is null and the hash matches.
* **M4. Lone surrogates are silently altered.** A source containing an unpaired UTF-16 surrogate is
  stored with U+FFFD, the save is acknowledged, and the client shows "Saved" for text the server
  does not hold. Test: `server.review.test.ts`, "a lone UTF-16 surrogate …". Fix: reject in
  `validate.source` when `!v.isWellFormed()` (400), or normalize on the client before sending.
* **M5. The JSON export omits `headRevisionId` and `publishedRevisionId`, and there is no import.**
  A re-import has to guess the public copy from `publishedSource`. Test: `server.review.test.ts`,
  "the JSON export cannot say …". The `d1 export` → `d1 execute` round trip *is* exact: same
  documents, revisions, ids, hashes and migration row on the seeded DB.
* **M6. Text typed during a restore or take-over request is discarded.** `restore()` and
  `takeOver()` call `loadText(server)` and `adopt()` with no check for edits made while the
  request was in flight. If an autosave loses the race to the restore, `adopt()` also overwrites
  the `conflict` state with "Saved". Fix: make the editor read-only while these requests run.
* **M7. Silent truncation.** `listRevisions` has `LIMIT 1000` and `listDocuments` has
  `LIMIT 2000`, and the UI does not say anything is missing. Fix: paginate, or show "older
  versions not shown".
* **M8. A chunked request body is fully buffered before the size check** (`readJson` trusts
  `Content-Length` and then reads everything). This happens only after authentication. Fix: read
  the stream with a running byte count.
* **M9. A large deletion inside one 10-minute window removes the earlier text from history.**
  Coalescing keeps only the window's last text, so "select all, type" leaves only undo. That is by
  design, but cheap to guard. Fix: force a new window, or a checkpoint, when a save shrinks the
  document by more than about 30 % or several hundred characters.

Also noted: a 2xx with an empty body makes `acked()` throw *after* clearing `pending`. The retry
then uses a new save id on the old base, which gives a false conflict on the author's own text.
This needs a misbehaving proxy, and the fix is to validate the response before mutating state.

---

## Verified as sound

* **Optimistic concurrency.** Three concurrent saves on one base give exactly one 200 and two 409s,
  with exactly one revision written. A stale base, including a future one, returns 409 with the
  server copy and writes nothing.
* **D1 batch atomicity.** A batch whose last statement fails rolls back the earlier `UPDATE`
  (checked on workerd's D1). The `INSERT` and `DELETE` are guarded on
  `head_revision_id = <fresh id>`, so a lost race writes nothing.
* **Coalescing and thinning SQL.** Neither ever deletes the head, the published revision, or a
  `create`, `checkpoint`, `restore`, `publish` or `import` revision. Coalescing never crosses
  `client_id`. (I reviewed the guards, and the existing random-session test plus my scenarios
  agree.) Thinning's 7-day loss of conflict versions is I6.
* **Save sequencing in one tab.**
  * One request in flight at a time, so responses cannot arrive out of order.
  * An indeterminate request is re-sent with the same id before anything newer, and the server
    replays it.
  * A reused id with different content returns 422, then a new id is used.
  * A 409 on the tab's own lost save is recognized as success.
  * Typing during a save keeps "Unsaved changes" and triggers a follow-up.
  * Backoff retries forever, capped at 30 s, plus `online` and Retry; it never gives up silently.
    It stops only when the view is destroyed, after the leave confirm.
* **Journal compare-and-delete.** `clearIfSaved` and `rebase` run in one IDB transaction, and an
  older ack never removes newer text (single tab). The journal is written before each send.
* **Recovery decisions (single tab).** Nothing is auto-applied. A base behind the server is a
  conflict. The `pendingSaveId === headSaveId` heuristic is correct for one tab: the head's
  `last_save_id` is only ever the save that produced it, and publish nulls it. It is fooled only
  through I3.
* **Auth.**
  * Fail-closed: with no flag, or with a non-loopback Host, every route returns 401.
  * A throwing verifier returns 401.
  * Identity headers, `X-Forwarded-For` and `X-Forwarded-Host` are ignored.
  * DNS rebinding is blocked on both servers.
  * The bypass flag is not in `wrangler.jsonc`.
  * `workers_dev: false` and `preview_urls: false` are set explicitly.
* **CSRF.**
  * Writes require `application/json`; a cross-site form or `text/plain` request returns 415.
  * A foreign `Origin` returns 403 before routing.
  * Preflights get 403 (or 401) with no CORS headers.
  * GETs are not readable cross-origin (no CORS, `nosniff`).
* **Input and SQL.**
  * Every value is bound, and sort/status/collection are whitelisted.
  * Injection strings in search, sort, collection, status and ids give 4xx, and the table is
    intact.
  * Source is limited to 1 MB of UTF-8, the body to 2.2 MB, labels to 120 characters, and ids to
    `[A-Za-z0-9_-]{1,100}`.
  * Unexpected errors return a generic 500 with no stack or SQL in the message.
* **Export.**
  * The Markdown tar extracts with GNU tar, including 80-character slugs through the ustar prefix
    and UTF-8 bodies.
  * The JSON export with `revisions=1` contains every revision source.
  * The `wrangler d1 export` → `execute` round trip is exact.
* **Repository hygiene.** `git ls-files` shows no `.wrangler/`, `.dev.vars`, `*.sql` dumps, `.db`
  or tar files. `.gitignore` covers `.wrangler/` and `.dev.vars*` (except the example). The only
  migration is the schema. Seed data comes from the already-public `src/content`.
