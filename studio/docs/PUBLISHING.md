# Publishing and media

How Survey Studio puts a document on alanjones.dev: the shared renderer on the public site
(Phase D), the media pipeline, and the GitHub publish commit (Phase E). For the formats see
`FORMAT.md`; for drafts and revisions see `PERSISTENCE.md`.

```
browser                         Worker (studio/worker)                 GitHub
───────                         ──────────────────────                 ──────
image ─► pipeline.ts            POST /api/media, PUT …/files/:name ─►  R2 (private)
         orientation, 640–2400  checks type/size/pixels/metadata
         re-encode, no EXIF
checks + diff (plan.ts)  ─────► POST …/publish/prepare   freeze plan
                                POST /api/publish/:id/blobs  ────────►  git blobs (images)
                                POST /api/publish/:id/commit ────────►  tree → commit → ref (ff only)
                                record in D1 (revision, sha, hash)
                                GET  /api/publish/:id/deploy ────────►  Actions run (optional)
                                                                        └► Pages build → alanjones.dev
```

## 1. Setup (Alan)

Publishing needs one secret: a GitHub token that can write this one repository. Nothing else.

1. **Create a fine-grained personal access token.** GitHub → Settings → Developer settings →
   Personal access tokens → Fine-grained tokens → Generate new token.
   - Resource owner: `aljones1816`. Repository access: **Only select repositories** →
     `aljones1816/aljones1816.github.io`.
   - Repository permissions: **Contents: Read and write**. (Metadata: Read is added automatically.)
   - Optional: **Actions: Read**, so the publish dialog can show the rebuild status. Without it the
     dialog shows the commit link only.
   - Nothing else: no Workflows, no Administration, no Pull requests, no account permissions.
   - Expiry: up to a year. Put a reminder in the calendar; an expired token fails cleanly ("GitHub
     refused the studio's token… Nothing was published").
2. **Store it as a Worker secret** (never in `wrangler.jsonc`, never in a `vars` entry, never in
   the repository):
   ```sh
   cd studio/worker
   npx wrangler secret put GITHUB_TOKEN     # paste the token at the prompt
   ```
3. **Check the vars** in `studio/worker/wrangler.jsonc`: `GITHUB_REPO`
   (`aljones1816/aljones1816.github.io`), `GITHUB_BRANCH` (`master`), `GITHUB_API_URL`
   (`https://api.github.com`), `PUBLIC_SITE_URL` (`https://alanjones.dev`).
4. **Create the private R2 bucket** (with the D1 database; `docs/DEPLOY.md` step 1):
   `npx wrangler r2 bucket create alanjones-studio-media`. Do not enable public access or an r2.dev
   URL on it.
5. **Apply the migrations**: `npx wrangler d1 migrations apply alanjones-studio --remote` (adds
   `0002_media_publish.sql`: media, publish jobs, published files).
6. **Branch protection** (recommended): if `master` is protected, allow the token's owner to push,
   or publishing fails with a 422/403 from GitHub and nothing changes. Do not allow force pushes;
   the studio never needs them.

**Local development.** Without `GITHUB_TOKEN`, publishing falls back to Phase C's record-only
publish (marks the document published in local D1, no commit), so the UI can be exercised. To
try the real pipeline locally without touching GitHub, point `GITHUB_API_URL` at a loopback fake
(`http://127.0.0.1:<port>`; any other host than `https://api.github.com` or loopback leaves
publishing unconfigured, so the token can never be sent elsewhere; the test suite's
`worker/test/fake-github.ts` runs over a real local git repository) and put a dummy token
in `studio/worker/.dev.vars` (gitignored). Never put a real token in `.dev.vars` on a shared machine.

**Revoking.** Delete the token on GitHub; publishing stops at once. Rotate by creating a new token
and running `wrangler secret put GITHUB_TOKEN` again.

The token never reaches the browser: it is read only in `worker/src/github.ts`, sent only to
`GITHUB_API_URL` with `redirect: "error"`, and never included in a response, error message or log.

## 2. The public site renderer (Phase D)

The site renders Markdown with `@survey-studio/render` (the studio's renderer) instead of Astro's
default Sätteri processor:

- `astro.config.mjs`: `markdown.processor: studioMarkdown({ drafts, resolvers,
  resolverDigest })`. Raw HTML is sanitized in every collection (`pages` get the narrow swatch
  profile), and error-level diagnostics fail the build outside `astro dev`. `studio/packages/render/src/astro.ts` adapts the renderer to
  Astro 7 and reuses Astro's own Shiki highlighter (`@astrojs/internal-helpers/shiki`) with the
  site's `shikiConfig`. `@astrojs/markdown-satteri` is removed.
- `src/lib/render-resolvers.mjs` builds the lookups for `::project`, `::article`, `::terrain` and
  studio images from the content frontmatter, `src/data/terrain/*.json` and
  `public/media/*/media.json`. The studio preview builds the same lookups with the same function
  (`siteResolvers`), so a card or an image renders to the same HTML in both places; only the image
  URL prefix differs (the studio serves drafts through its authenticated API).
- `resolverDigest` (a hash of that data) is part of the processor's cache key, so a renamed note
  or a new image re-renders the pages that refer to it.
- Styles: `studio/packages/render/styles/components.css` is loaded after `global.css` in
  `BaseLayout.astro`; KaTeX's stylesheet is linked only on pages whose HTML contains math
  (`hasMath`, set by the processor). The note/prose/page-header styles moved from three `.astro`
  files into `src/styles/editorial.css`, which the studio preview now imports directly instead of
  extracting them from the `.astro` sources.
- `src/data/redirects.json` (empty until a slug is renamed) feeds Astro's `redirects`; redirect
  sources are excluded from the sitemap.

**Parity evidence.** Built before and after, in production and `SHOW_DRAFTS` modes, and compared
file by file (`dist/`, 79 files before):

| | production | drafts |
|---|---|---|
| Pages | 13 | 14 |
| Identical files (RSS, sitemap, assets, terrain…) | 65 | 65 |
| HTML differing only in stylesheet links / bundled CSS | 13 | 14 |
| HTML differing in anything else | **0** | **0** |
| New assets | `katex.min.css` + 59 KaTeX fonts (emitted, linked only on math pages; none today) | same |

The only changed asset is the BaseLayout CSS bundle (it now also contains `components.css` and
`editorial.css`). Because the CSS moved, every element's computed style was also compared on every page at
1440/1024/768/390 px (during development; the comparison did not finish on the final build, whose
HTML parity above was re-checked). Apart from small `ch`-based widths that also vary between two
loads of the same build (font timing), it found one real difference, fixed before landing: an `.note__title { grid-column: 1 / 11 }` rule
in `[slug].astro` never applied while scoped (a more specific global rule won), and would have
applied once unscoped; it was removed so rendering stays exactly as before.

CI is unchanged (`npm ci && npm run check && npm run build`): the site imports the renderer's
TypeScript source directly (Vite compiles it), and its one runtime dependency, `katex`, is now a
root dependency at the same version the studio uses.

## 3. Media

**Pipeline (browser, `app/src/media/pipeline.ts`, no dependencies).** Decoding and resizing a photo
takes far more than the Worker's 10 ms CPU, so it happens on the device:

1. Read the bytes; refuse anything over 30 MB, anything whose magic bytes are not JPEG, PNG, WebP,
   AVIF, HEIC or GIF, and anything that looks like markup (SVG is refused, never sanitised).
2. Content id = first 16 hex digits of SHA-256 of the original (uploading the same file twice gives
   the same record).
3. Decode with `createImageBitmap(…, { imageOrientation: "from-image" })` (an `<img>` fallback for
   types the browser only decodes in `<img>`), so EXIF orientation is applied to the pixels.
4. Resize (repeated halving, then one high-quality step) to each of **640, 1024, 1600, 2400 px**
   that is narrower than the image, plus the image's own width when it is ≤ 2400. Never upscaled.
5. Re-encode from pixels on a canvas. A canvas writes only pixels, so EXIF, GPS, XMP, IPTC, ICC
   and comments cannot carry over. Every output is then parsed (`worker/src/imagemeta.ts`) and
   refused if any metadata block, or an unexpected size, is present.

**Format: WebP, one format per image.** WebP where the browser's canvas can encode it (checked by
encoding a probe and sniffing the result, not by user agent): every browser the site supports
decodes WebP (Safari since 14), and it is roughly a quarter to a third smaller than JPEG at equal
quality, so a JPEG fallback would only add bytes to the repository. Safari cannot encode WebP from
a canvas, so on an iPhone or iPad the derivatives are JPEG (PNG when the image has transparency;
JPEG with transparency is flattened onto the site's paper colour). AVIF is not used: no browser
encodes it reliably from a canvas.

**Storage.** The original and the derivatives go to the private R2 bucket. Only derivatives are
ever published; the original never leaves R2 (it is served back only to the signed-in author, as
a download).

**Worker checks (`worker/src/media.ts`).** Declared type and size must match the request; the
body is read with a running byte limit (30 MB originals, 8 MB derivatives); magic-byte sniff must
match the declared type; markup is refused; derivatives must have the registered pixel size and
**no metadata** (422 `metadata_present` otherwise) — the browser strips, the server verifies. The
git blob id of each derivative is computed at upload so publishing can skip blobs GitHub has.

**Serving.** `GET /api/media/:id/files/:name`, behind the same Access authentication as drafts:
`Cache-Control: private, max-age=86400`, `ETag`/304, `X-Content-Type-Options: nosniff`,
`Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`,
type from the database record (never from the request), originals as attachments.

**Library (`app/src/views/media.ts`).** Grid with alt text, caption and credit (editable), the
documents that use each image (draft and/or published), upload by picker or drag and drop. Delete
is refused while any published copy uses the image (the public page would break; remove it there
and publish first), and asks for confirmation, listing the drafts, while only drafts use it.

**Editor.** Drop or paste images into the rich editor: into the empty slot of the figure, gallery,
comparison or inset under the pointer, appended to a gallery, or as a new figure. Empty image slots
open the library picker. The upload dialog asks for alt text while the image processes. Markdown
gets `![alt](/media/<id>/<width>.<ext>)`; the public build adds `width`, `height`, `srcset` and
`sizes` from `public/media/<id>/media.json`.

**Alt text is required to publish** an image from the library: the publish checklist shows an
error, and the Worker refuses the plan (422 `alt_missing`) if the client is bypassed.

**Proof (`app/test/browser/exif.browser.ts`, `npm run test:browser -w @survey-studio/app`).**
Headless Chromium runs the real pipeline on a JPEG carrying APP1 EXIF (orientation 6, camera make,
a GPS IFD with latitude/longitude rationals), an APP1 XMP packet with `exif:GPSLatitude`, and a COM
comment, and on a PNG with `eXIf`, `iTXt` XMP and `tEXt` chunks. Each WebP and JPEG output is
parsed and then searched byte by byte for every marker and value put in (Exif header, TIFF headers
both byte orders, `ns.adobe.com`, `xmpmeta`, `GPS`, the camera make, the comment, the exact
latitude/longitude rational bytes): none survive. Orientation is applied (dimensions swapped, the
green corner marker moved from top-left to top-right). SVG and non-images are refused.

## 4. The publish commit

**One atomic commit.** Publishing a document writes, in a single commit on `master`:

- `src/content/<collection>/<slug>.md` — the exact working copy that was reviewed;
- `public/media/<id>/<width>.<ext>` and `public/media/<id>/media.json` for each library image the
  document uses (never the original, never alt text — that lives in the Markdown);
- on a slug rename: deletion of the old file and an entry in `src/data/redirects.json`;
- deletion of media files that this document published before and no other published document
  uses any more.

It is built with the Git Data API: image blobs first (`POST /git/blobs`), then one tree on top of
the current head's tree (`POST /git/trees` with `base_tree`; text files inline), one commit with
the head as its only parent, and a fast-forward-only ref update (`PATCH /git/refs/heads/master`,
`force: false`). Until that last call the branch is untouched: blobs and trees that no ref points
at are invisible and garbage-collected by GitHub. A failure at any step leaves the repository as
it was (tested at blobs, trees and commits).

**Three requests from the browser** (each under the Workers Free limits of 10 ms CPU and 50
subrequests):

1. `POST /api/documents/:id/publish/prepare {publishId, baseVersion, kind}` — re-checks the
   document on the server (frontmatter parses, not `draft: true` / `published: false`, library
   images have alt text and are fully uploaded, at most 60 images), then freezes the plan (paths,
   git blob ids, expected current file ids) in `publish_jobs`. Refused with 409 if the document
   changed after the review.
2. `POST /api/publish/:id/blobs`, repeated — uploads up to 30 image files / 4 MB per call from R2 to
   GitHub, skipping blobs already published. Progress is stored, so the browser can resume.
3. `POST /api/publish/:id/commit` — at most ~8 GitHub calls per attempt, up to 3 attempts.

**Concurrency: expected parent, fast-forward only, never force.** Each attempt reads the head,
then checks that every file this commit overwrites or deletes still holds what the studio last
wrote there (the `published_files` table; for imported files, the git id of the published
revision) and that new paths do not exist. If someone pushed an unrelated change meanwhile, the
commit is simply rebuilt on the new head (the tree is applied on top of the new head's tree, so
their change is kept). If the ref update loses a race (422 not fast-forward), it retries on the
new head, up to 3 times, then fails with "the branch kept changing… Nothing was published". If a
file the studio owns was changed in git, it fails with 409 `repo_conflict` naming the file —
it never overwrites someone else's edit, and it never force-pushes.

**Idempotency: a retry never double-commits.** The browser makes the publish id once per document
and version and keeps it in `sessionStorage`, so "Try again" after a lost answer sends the same id.
`prepare` with a known id returns the existing job; `commit` on a recorded job returns the stored
result. Every commit message ends with a trailer `Studio-Publish: <publishId>`. Before committing,
the Worker checks whether the head (or, if an earlier attempt may have landed, one of the last 10
commits touching the file) already carries that trailer; if so it records that commit instead of
making another. Tested by dropping GitHub's answer after the ref moved, including with an
unrelated push on top before the retry.

**Recorded in D1 in one batch:** a `published` revision with the exact source, the published hash,
commit sha and path on the document, its published media, the files written (`published_files`)
and the job's status. The document's status becomes `published`; if Alan kept typing while it was
publishing, the publish revision is recorded beside the newer head and the status is
`published, with unpublished changes`.

**Unpublish** is the same pipeline with one commit that deletes the Markdown file (and media no
other published document uses). The draft and its history stay. No redirect is added: the page is
gone on purpose.

**Rename** (change the slug, then publish the update): one commit that writes the new file,
deletes the old one, and adds `"/notes/old": "/notes/new/"` to `src/data/redirects.json` (Astro
emits a redirect page at the old URL; keys are written without the trailing slash, as Astro's
`redirects` config expects). Renaming again rewrites earlier entries to the final address, so there
are no chains. If a document is later published again at an old URL, that
redirect is removed. Workbench entries are anchors on `/workbench/`, so they get no redirect.

**Rebuild status.** The Pages workflow (`.github/workflows/deploy.yml`) runs on every push to
`master`. After the commit, the dialog shows the commit link at once and, if the token has Actions:
read, polls `GET /api/publish/:id/deploy` (the newest workflow run for the commit) until it
succeeds or fails. A failed build leaves the previous version of the site up.

**What can never reach the repository:** another document's draft (the plan contains only this
document's file), a draft's media (only images this document references, and only derivatives),
originals, alt-text-less library images, `draft: true` / `published: false` files, and anything
when the version changed after review. The tests scan every commit's added bytes for draft
markers.

## 5. Tests

- `worker/test/publish.test.ts` (21) runs the Worker against `worker/test/fake-github.ts`, a fake
  GitHub API over a **real local git repository** (blobs, trees, commits and refs are real git
  objects; the ref update is a compare-and-swap with `git update-ref`). Covers: first publish,
  update with blob reuse, refusals, stale review, draft-safety scan of the commit, rebase over an
  unrelated push, git-side conflict, unowned existing file, branch kept moving, two lost-answer
  retries (no double commit), prepare idempotency, failure midway at trees/commits/blobs (repo
  unchanged, retry succeeds), bad and missing token, a 64-image publish within the subrequest
  budget, rename with redirects, unpublish with media cleanup, update of an imported file.
- `worker/test/media.test.ts` (9): idempotent registration, SVG refusal (also disguised as PNG),
  magic bytes / declared size / content type / pixel size, metadata refusal, field validation,
  authenticated private serving headers, usage and safe delete (draft warning, published refusal),
  alt/caption/credit edits.
- `app/test/browser/exif.browser.ts` (5): the EXIF proof above.
- `packages/render/test/published.test.ts` (7): the published-blocks fixture (figure, pull quote,
  gallery with srcset/sizes), resolver parity between studio and site.

## 6. Limits and risks

- **Workers Free:** a blob call is capped at 30 files / 4 MB (base64 of 4 MB is native and fast;
  `Uint8Array.prototype.toBase64` is available in workerd), a commit at ~8 subrequests per attempt.
  A document can publish at most 60 images at once.
- **Repository growth:** every published image adds up to four WebP files (typically 30–400 KB
  each). Deleting media in the studio removes it from `master` but not from git history.
- **`draft: true` is not publishable.** The repository is public, so a "hidden" file would still be
  readable on GitHub. Two existing repository files are marked `draft: true`
  (`notes/typography-specimen.md`, `pages/now.md`); they can be edited in the studio but not
  published from it until the flag is turned off. Use Unpublish to take a page down.
- **Out-of-band edits:** if a published file is edited in git, the next studio publish of that
  document refuses (409 `repo_conflict`) until the studio copy is brought in line. This is
  deliberate: no silent overwrites.
- **Astro internals:** the adapter uses `@astrojs/internal-helpers/shiki`; a breaking change in a
  future Astro would show up in the parity build. The fallback is `shiki` directly.
- **Content cache:** Astro caches rendered Markdown; the processor's cache key includes
  `resolverDigest`, so changes to titles, terrain data or media manifests invalidate it.
- **Token scope:** a fine-grained token with Contents write can change any file in the repository
  (including workflows only if Workflows permission is granted — do not grant it). Keep it to the
  one repository, and rotate it yearly.
