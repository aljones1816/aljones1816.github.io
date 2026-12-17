# Publishing and media

How Survey Studio puts a document on alanjones.dev. **The studio is the only home of the site's
content**: its D1 database holds every document and revision, its private R2 bucket holds the
images, and the repository holds only code. Publishing records a version as published in D1 and
asks GitHub Actions to rebuild the site; the build pulls the published content from D1 and R2.
For the formats see `FORMAT.md`; for drafts and revisions see `PERSISTENCE.md`.

```
browser                         Worker (studio/worker)                 GitHub Actions / Cloudflare
───────                         ──────────────────────                 ───────────────────────────
image ─► pipeline.ts            POST /api/media, PUT …/files/:name ─►  R2 (private)
         orientation, 640–2400  checks type/size/pixels/metadata
         re-encode, no EXIF
checks + diff (plan.ts)  ─────► POST /api/documents/:id/publish
                                checks again, then one D1 batch:
                                revision, published_*, redirects, job
                                start the rebuild  ──────────────────►  site-deploy.yml (dispatch)
                                GET /api/publish/:id/deploy ◄────────    content.mjs pull (D1 + R2)
                                                                          check → build → deploy
                                                                          └► alanjones.dev
```

## 1. Setup (Alan)

Publishing needs one secret: a GitHub token that can start the site's deploy workflow. It cannot
change any file in the repository.

1. **Create a fine-grained personal access token.** GitHub → Settings → Developer settings →
   Personal access tokens → Fine-grained tokens → Generate new token.
   - Resource owner: `aljones1816`. Repository access: **Only select repositories** →
     `aljones1816/aljones1816.github.io`.
   - Repository permissions: **Actions: Read and write** (starts the rebuild and shows its status).
     Metadata: Read is added automatically.
   - Nothing else: no Contents, no Workflows, no Administration, no account permissions.
   - Expiry: up to a year. Put a reminder in the calendar. An expired token does not lose anything:
     the publish is recorded and the dialog says the rebuild could not start.
2. **Store it as a Worker secret** (never in `wrangler.jsonc`, never in a `vars` entry, never in
   the repository): Cloudflare dashboard → Workers & Pages → `alanjones-studio` → Settings →
   Variables and Secrets → Add → type **Secret**, name `GITHUB_TOKEN`; or
   ```sh
   cd studio/worker
   npx wrangler secret put GITHUB_TOKEN     # paste the token at the prompt
   ```
3. **Check the vars** in `studio/worker/wrangler.jsonc`: `GITHUB_REPO`
   (`aljones1816/aljones1816.github.io`), `GITHUB_BRANCH` (`master`), `GITHUB_WORKFLOW`
   (`site-deploy.yml`), `GITHUB_API_URL` (`https://api.github.com`), `PUBLIC_SITE_URL`
   (`https://alanjones.dev`).
4. **The build's Cloudflare token** (`CLOUDFLARE_API_TOKEN` in the `studio` GitHub environment)
   must be able to read D1 (it already applies the studio's migrations) and R2 (Workers R2
   Storage: Read). Every pull checks R2 access, so a missing permission fails the deploy (the
   previous site stays up) instead of waiting for the first published image.

**Local development.** Without `GITHUB_TOKEN` publishing still records in local D1; the dialog says
the rebuild is not configured. `GITHUB_API_URL` may only be `https://api.github.com` or a loopback
address (tests use a stub), so the token can never be sent elsewhere. The site itself builds from
`fixtures/content/` (`npm run dev` copies them in when there is no content), or from the live
studio with `npm run content:pull` (needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`).

**Revoking.** Delete the token on GitHub; publishing keeps recording but stops rebuilding the
site. Rotate by creating a new token and setting the secret again.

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
- `src/data/redirects.json` (written by `scripts/content.mjs` from the studio's `redirects`
  table; missing means none) feeds Astro's `redirects`; redirect sources are excluded from the sitemap.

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
quality, so a JPEG fallback would only add bytes. Safari cannot encode WebP from
a canvas, so on an iPhone or iPad the derivatives are JPEG (PNG when the image has transparency;
JPEG with transparency is flattened onto the site's paper colour). AVIF is not used: no browser
encodes it reliably from a canvas.

**Storage.** The original and the derivatives go to the private R2 bucket. Only derivatives are
ever published; the original never leaves R2 (it is served back only to the signed-in author, as
a download).

**Worker checks (`worker/src/media.ts`).** Declared type and size must match the request; the
body is read with a running byte limit (30 MB originals, 8 MB derivatives); magic-byte sniff must
match the declared type; markup is refused; derivatives must have the registered pixel size and
**no metadata** (422 `metadata_present` otherwise) — the browser strips, the server verifies.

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

## 4. Publishing

**One request.** `POST /api/documents/:id/publish {publishId, baseVersion, kind, clientId}`
(`kind` is `publish` or `unpublish`). The Worker:

1. returns the stored result if this `publishId` was already recorded (the browser makes the id
   once per document and version and keeps it in `sessionStorage`, so "Try again" after a lost
   answer never records twice);
2. refuses with 409 if the document changed after the review (`baseVersion`);
3. for a publish, checks again on the server: the frontmatter parses and passes the collection's
   checks, it is not `draft: true` / `published: false`, library images have alt text, exist, are
   fully uploaded, and number at most 60;
4. records everything in **one D1 batch**: a `publish` revision with the exact source (the
   document's new head), the document's `published_revision_id`, `published_path`,
   `published_hash` and `published_media`, the redirect changes, and a `publish_jobs` row;
5. asks GitHub to run `site-deploy.yml` (`workflow_dispatch` on `master`).

If step 5 fails (no token, expired token, GitHub down), the publish **stays recorded**: the dialog
says so and offers "Rebuild the site", which is also in Settings (`POST /api/rebuild`). Any later
rebuild picks it up too, because the build always pulls everything that is published.

**The build** (`.github/workflows/site-deploy.yml`) runs `node scripts/content.mjs pull`: one D1
query for the published revision of every published document, one for redirects, one for the
media rows, then each image derivative from R2. It writes `src/content/`, `public/media/` and
`src/data/redirects.json` (none of them in git), checks every path, slug, media id and file name,
and requires `pages/home` and `pages/now`. Then type-check, build, secret scan, and
`content.mjs verify`, which refuses to deploy anything but content pulled from the studio.
Concurrent rebuilds cancel the older run, so the newest content wins. A failed build leaves the
previous version of the site up.

**Rebuild status.** The dialog polls `GET /api/publish/:id/deploy`, which finds the workflow run
started after the publish, until it succeeds or fails.

**Unpublish** clears the published columns; the next build leaves the page out. The draft and its
history stay. No redirect is added: the page is gone on purpose.

**Rename** (change the slug, then publish the update): the redirect `"/notes/old": "/notes/new/"`
is stored in the `redirects` table (keys without the trailing slash, as Astro's `redirects`
config expects). Renaming again rewrites earlier entries to the final address, so there are no
chains; publishing again at an old URL removes that redirect. Workbench entries are anchors on
`/workbench/`, so they get no redirect.

**Delete.** A published document can be deleted from the inspector; it asks first, deletes the
document, its revisions and redirects pointing at it, and starts a rebuild.

**What can never reach the site:** a draft (the build reads only published revisions, never a
head), a version that changed after the review, an image no published document uses, an original
(only derivatives are pulled), `draft: true` / `published: false` documents.

**Backups.** A cron trigger (`17 7 * * *`) writes a full export (documents, revisions, media rows,
redirects) to `backups/survey-studio-YYYY-MM-DD.json` in R2 and keeps 30 days (`BACKUP.md`).

## 5. Tests

- `worker/test/publish.test.ts` stubs GitHub's API: publish, retry with the same id, refusals,
  stale review, renames and redirect chains, unpublish, rebuild refused (and `/api/rebuild`),
  local development without a token, images, deploy status, deleting a published document, and
  the nightly backup.
- `worker/test/media.test.ts`: idempotent registration, SVG refusal (also disguised as PNG),
  magic bytes / declared size / content type / pixel size, metadata refusal, field validation,
  authenticated private serving headers, usage and safe delete, alt/caption/credit edits.
- `app/test/browser/exif.browser.ts`: the EXIF proof above.
- `packages/render/test/published.test.ts`: the published-blocks fixture (figure, pull quote,
  gallery with srcset/sizes), resolver parity between studio and site.

**Parity of the move.** When content moved out of the repository (17 Dec 2026) the live D1 was
compared byte for byte with the repository's `src/content/` (one page, the colophon, was synced
into the studio first), and the site built from `content.mjs pull` was byte-identical to the site
built from the repository.

## 6. Limits and risks

- **The build depends on the studio.** If D1 or R2 cannot be read, the deploy fails and the
  previous site stays up. Pull-request checks build from `fixtures/content/` and never touch
  production data.
- **`draft: true` is not publishable**: the site would hide it anyway. Use Unpublish to take a page
  down.
- **A document can publish at most 60 images at once.**
- **Astro internals:** the renderer adapter uses `@astrojs/internal-helpers/shiki`; a breaking
  change in a future Astro would show up in the parity build. The fallback is `shiki` directly.
- **Content cache:** Astro caches rendered Markdown; the processor's cache key includes
  `resolverDigest`, so changes to titles, terrain data or media manifests invalidate it.
- **Token scope:** Actions read/write can start and cancel workflow runs on this repository; it
  cannot change files. Keep it to the one repository, and rotate it yearly.
