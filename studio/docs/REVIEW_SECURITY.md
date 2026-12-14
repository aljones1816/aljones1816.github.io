# Survey Studio: Phase F security review

Independent review of commit `169a8c6` (branch `claude/vigilant-lamport-f820gz`) before the
studio is deployed to `studio.alanjones.dev` behind Cloudflare Access. I verified behaviour by
running the code rather than taking the tests or docs on trust: `wrangler dev` locally, the Worker
handler against a real local D1, the site's own Markdown processor, and Chromium via Playwright.

**Verdict.** The authentication and deployment layer (Access JWT verification, fail-closed config,
no second hostname, CSRF and cross-site refusal, media privacy, publish path confinement, token
handling) is sound. I found no way to reach drafts, media or the GitHub token without a valid Access
identity. The serious problems are all on the **public site**: Markdown published from the studio
can put script on `alanjones.dev`. One of these (SEC-01) gets through the studio's own publish
checks without a single warning. **Fix SEC-01 before deploying. Fix SEC-02 to SEC-04 in the same
change, before the first real publish.**

| ID | Severity | Summary |
|---|---|---|
| SEC-01 | **Blocker** | Sanitizer placeholder smuggling → attribute breakout → stored XSS on alanjones.dev (any collection, no warning) |
| SEC-02 | Important | Component `layout` attribute emitted unescaped; only the browser-side publish check stops it |
| SEC-03 | Important | `pages` are rendered with raw HTML trusted on the site, but the studio says "Raw HTML not rendered" and publishes them |
| SEC-04 | Important | `javascript:` URLs in frontmatter `links[].href` pass every check and render as live links on the site |
| SEC-05 | Minor | HTML comments and `[Draft…]` placeholders are committed verbatim to the public repository, with no warning |
| SEC-06 | Minor | The server-side metadata check on public derivatives misses trailing bytes and unknown chunks |
| SEC-07 | Minor | Quadratic regexes in the save path's `wordCount` can exceed the Workers Free CPU limit |
| SEC-08 | Minor | Email comparison uses Unicode `toLowerCase` (KELVIN SIGN `K` → `k`) |
| SEC-09 | Minor | Opening `/new/:collection` creates a document on navigation, so any link can create documents |

PoCs are in `studio/review/security/`. None of them is part of `npm test`:

```sh
cd studio
node --experimental-strip-types review/security/public-xss.poc.mts      # SEC-01/02/03 in Chromium; exit 1 = script ran
npx vitest run --config review/security/vitest.config.ts               # SEC-xx tests FAIL by design (11), "sound:" tests pass (5)
node review/security/preview-sandbox.check.cjs                         # verification: the preview frame does not run the payloads
```

---

## Blocker

### SEC-01: placeholder smuggling in the inline-HTML sanitizer → stored XSS on alanjones.dev

**Where:** `packages/render/src/html.ts` `inlinesWithHtml()` together with `sanitize.ts`.

When a paragraph mixes Markdown and inline raw HTML, the renderer builds one string: raw HTML pieces
plus a placeholder `\u0001N\u0002` for each rendered Markdown node. It sanitizes that string, then
replaces every `\u0001N\u0002` in the **output** with the rendered HTML of node N. The sanitizer
decodes character references in attribute values (`&#1;` → U+0001) and does not strip U+0001/U+0002,
so an author-controlled attribute value can spell a placeholder. After sanitizing, the renderer
pastes rendered Markdown into that attribute. Rendered text does not escape `"` (and `\"` survives
smartypants), so the text breaks out of the attribute:

```md
Hello \" onerror=alert(document.domain) x=\" <img src="/nope.png" alt="&#1;0&#2;">
```

renders, through the exact processor `astro.config.mjs` uses for `notes`, to:

```html
<p>Hello " onerror=alert(document.domain) x=" <img src="/nope.png" alt="Hello " onerror=alert(document.domain) x=" "> world</p>
```

The public site sends no CSP, so the handler runs on page load. `publishChecks` (the studio's publish
gate) reports **0 errors and 0 warnings**, because nothing was "removed" by the sanitizer. Any
collection is affected (notes, projects, workbench), and so is anything else that goes through
`sanitizeHtml(…, { placeholders: true })`. A crafted snippet pasted into the source editor is enough;
in the rich editor the inline HTML shows as an opaque code chip.

In the studio itself the payload is inert: the preview frame is `sandbox="allow-same-origin"` with no
`allow-scripts`, under `script-src 'self'` (verified, `preview-sandbox.check.cjs`).

**Repro:** `public-xss.poc.mts` (prints "script ran: YES") and the two `SEC-01` tests in
`security.review.test.ts`.

**Fix:**
1. In `sanitizeHtml`, remove U+0000–U+0008, U+000B, U+000E–U+001F (at least U+0001/U+0002) from
   every decoded attribute value and text run. Better still, make `decodeEntity` map C0 control
   references to U+FFFD.
2. In `inlinesWithHtml`, use an unguessable per-call marker (e.g. random 128-bit hex) instead of
   `\u0001N\u0002`. Substitute only markers that appear in text position, and check that each one is
   used exactly once (otherwise fall back to escaping the raw HTML).
3. Add a regression test that parses the output with a real HTML parser and checks every attribute
   against the policy. The existing fuzz corpus calls `sanitizeHtml` directly, so it never exercised
   the placeholder path.
4. Defence in depth for the whole public-site XSS class: give alanjones.dev a CSP. The site's own
   inline scripts are few (`LivingTerrain.astro`), so hashes or `'self'` plus a nonce-free design is
   achievable. In the root `wrangler.jsonc` asset Worker that is a `_headers` file in `public/`.

---

## Important

### SEC-02: component `layout` attribute emitted unescaped; no server-side gate

**Where:** `packages/render/src/components.ts` `layoutClass()`, used by `figure`, `compare`, `gallery`,
`chart` and `terrain`. Directive validation runs, but rendering does not depend on it:
`validateDirectives` only *reports* an invalid value, and the renderer interpolates
`attr(node,"layout")` raw into `class="…"`.

```md
:::figure{layout='"><img src=/x onerror=alert(document.domain)>'}
![a](/x.png)
:::
```

→ `<figure class="figure figure--"><img src=/x onerror=alert(document.domain)> layout--…">`

The browser-side publish gate turns this into an error and disables Publish. But the gate is the
**only** barrier. `POST /api/documents/:id/publish/prepare` and `/commit` do no validation (by design:
rendering stays out of the Worker), so a hand-made API call, a client bug, or a future client
publishes it. The Astro build only `console.warn`s on renderer errors, so CI builds and deploys it.

**Repro:** `public-xss.poc.mts` (SEC-02 executes); tests `SEC-02` and `SEC-02/03` (the Worker answers
200 to prepare and plans to write the file).

**Fix:** escape `layout` in `layoutClass` and, at render time, ignore any value outside the
component's `values` (use the default). Audit every `attr()` use in `components.ts` the same way.
`cols`, `side`, `size` and `kind` are escaped today; `layout` is not. Then add a build-time backstop:
make `astro.ts` throw on error-level diagnostics when not in dev, so a document that fails
validation cannot be deployed whatever path it took into git.

### SEC-03: `pages` are trusted (raw HTML passthrough) on the site, and the studio can publish them

**Where:** `astro.config.mjs` (`trustedCollections: ["pages"]`), `packages/render/src/astro.ts`,
`worker/src/validate.ts` (`COLLECTIONS` includes `pages`), `app/src/api/plan.ts`.

The comment in `astro.ts` says "Everything the studio publishes is sanitized". That is not true. The
studio imports the 7 site pages, edits them, and publishes them to `src/content/pages/`, where the site
renders raw HTML **unsanitized**. Worse, the publish gate runs the sanitizing `validate()`, so for
`<img src=x onerror=…>` or `<script>` in a page it shows only a *warning*, "Raw HTML not rendered:
onerror on <img>", which is the opposite of what will happen. The preview (trusted for pages, but
sandboxed without scripts) shows nothing running. STUDIO_SPEC §7 says "Do not allow … untrusted
JavaScript from the writing interface."

**Repro:** `public-xss.poc.mts` (SEC-03 executes; the gate says "allows publish (1 warning: Raw HTML
not rendered…)"); test `SEC-03` (the Worker plans the commit).

**Fix (pick one):**
- Render `pages` sanitized, and extend the allowlist for what the colophon actually needs, for
  example `span` with `class` limited to `swatch` and `style` limited to
  `^--swatch:\s*#[0-9a-f]{3,8};?$`. This is the cleanest option: then nothing is trusted.
- Or keep trust only for files the studio does not manage. Refuse to publish (client **and** Worker)
  any `pages` document whose body contains raw HTML that `sanitizeHtml` would change. In the studio,
  label such pages "hand-written in git" and make them read-only.

Either way, make the publish check's wording match how the target collection is actually rendered.

### SEC-04: `javascript:` URLs in frontmatter links render as live links on the site

**Where:** `src/content.config.ts` (`link = { label: z.string(), href: z.string() }`, used by
projects, workbench and the pages home `link`), `src/pages/projects/[slug].astro:52`,
`src/pages/workbench.astro:48`. `app/src/lib/collections.ts` does not validate `links`.

```yaml
links:
  - label: "Source"
    href: "javascript:alert(document.domain)"
```

The studio's frontmatter parser accepts this, `publishChecks` returns no issues at all, and Astro
renders `<a href="javascript:…">`. Astro escapes attribute values but does not filter URL schemes.
Clicking the link runs script on alanjones.dev (no CSP).

**Repro:** test `SEC-04` (`publishChecks` returns `[]`).

**Fix:** in `content.config.ts`, add
`href: z.string().refine((u) => /^(https?:|mailto:|\/(?!\/)|#)/i.test(u.trim()))`. The build then
fails on a bad URL, whatever wrote it. Mirror the same rule in `validateFields` so the studio shows it
as an error. Apply it to every URL-typed frontmatter field (`src` in pages too).

---

## Minor

### SEC-05: comments and `[Draft…]` placeholders are committed verbatim to the public repository

Publishing writes the document's exact source to `src/content/…/*.md` in a **public** GitHub repo.
The site drops `[Draft…]` paragraphs from production HTML, and the sanitizer drops `<!-- … -->`
comments, so neither appears on alanjones.dev. Both are readable on GitHub, though, and the studio
preview shows placeholders as obviously private ("draft" styling). The publish review gives no
warning. STUDIO_SPEC §19: "no draft data included in public builds or repositories."
**Repro:** test `SEC-05`. **Fix:** add a publish-check warning (or an error for comments) that lists
HTML comments and `[Draft` blocks with their line numbers, worded "this text will be public in the
repository". Optionally strip comments on publish (this breaks byte-identity with the revision, so a
warning is simpler).

### SEC-06: public-derivative metadata check has gaps

`worker/src/imagemeta.ts` is the server's defence-in-depth check that derivatives (which become public
files in the repo) carry no private metadata. It misses:
- PNG: any bytes after `IEND` (a whole JPEG with GPS EXIF, or an HTML polyglot, can be appended), and
  unknown or private ancillary chunks (`prVt`, `caNv`, …);
- JPEG: anything after the first `SOS` (APPn/COM between progressive scans, bytes after `EOI`);
- WebP: bytes beyond the RIFF size, and unknown chunks.

I verified through `wrangler dev` that a PNG derivative with trailing HTML is accepted (`200 stored`),
and that a derivative with trailing EXIF/GPS bytes passes `hasPrivateMetadata`. The browser pipeline
re-encodes through a canvas, so a correct client never produces these files. The gap only matters for
a buggy client or a hand-made request. Studio serving is safe: record-derived `Content-Type`,
`nosniff`, `CSP: sandbox`. **Repro:** tests `SEC-06`. **Fix:** allowlist chunks (PNG: IHDR, PLTE,
IDAT, IEND, tRNS, gAMA, cHRM, sRGB, pHYs; WebP: VP8/VP8L/VP8X/ALPH/ANIM/ANMF/ICCP), require the
file to end exactly at `IEND`, `EOI` or the RIFF end, and scan JPEG markers through to `EOI`.

### SEC-07: quadratic regexes in the save path

`worker/src/derive.ts` `wordCount()` (same rule in `app/src/lib/text.ts`):
`/!\[[^\]]*\]\([^)]*\)/g` and `/\]\([^)]*\)/g` are O(n²) on unbalanced input. 200 KB of `](` takes
**6.6 s** of CPU in Node, and 60 KB takes about 600 ms. The Workers Free limit is 10 ms, so such a
document can never be saved (error 1102), and the browser stalls on the same rule. Only the author can
trigger it, but it is a reliability trap. **Repro:** test `SEC-07`. **Fix:** bound the inner classes
(`[^\]\n]{0,1000}`, `[^)\s]{0,2000}`) or replace them with a single linear scan.

### SEC-08: email comparison folds Unicode

`checkClaims` compares `payload.email.trim().toLowerCase()` with `ALLOWED_EMAIL.toLowerCase()`.
`"Kate@example.com".toLowerCase() === "kate@example.com"` (KELVIN SIGN), so a token for a
different identity matches. This is only reachable if the Access policy is widened *and* an IdP
issues such an address, because Access's own email policy is the first gate. **Repro:** test `SEC-08`.
**Fix:** refuse non-ASCII emails, and lowercase ASCII only (`s.replace(/[A-Z]/g, c => c.toLowerCase())`).

### SEC-09: GET navigation to `/new/:collection` creates a document

`app/src/main.ts` creates a document when the `/new/:collection` route renders. Any page, including
an injected link on alanjones.dev, can send Alan to `studio.alanjones.dev/new/notes`. The SPA shell
is static, so the Worker never sees a cross-site request: the API call is same-origin. Impact is
junk "untitled" drafts only. **Fix:** create on first save, or render a "Start writing" button
when the navigation did not come from inside the app.

### Informational

- **Claims before signature.** `verify()` checks `iss`/`aud`/`email` before fetching keys, so
  response timing distinguishes "right email and AUD" from "wrong" for forged tokens. This is only
  observable by someone who reaches the Worker without passing Access. Acceptable. Reordering (signature
  first) would remove the oracle at the cost of a JWKS fetch for junk tokens. The refetch limiter
  already bounds that.
- **`wrangler dev` Local Explorer.** wrangler 4.173 serves `/cdn-cgi/local/explorer/api` (D1, R2) on
  the dev port without the dev token. It checks Host and Origin (rebinding and cross-origin both
  refused, verified), and it binds to 127.0.0.1. It is equivalent to reading `.wrangler/` from disk.
  It is one more reason never to run `wrangler dev --ip 0.0.0.0`; PERSISTENCE.md already says not to.
- **Pages slugs and redirects.** A `pages` slug or rename can create a redirect key such as `/notes`,
  which would collide with a site route (`/notes/`). Consider reserving `notes`, `projects`,
  `workbench`, `media`, `terrain`, `rss.xml` and `404` as page slugs.
- **Dev tooling advisories.** `npm audit` (all deps) in `studio/` reports happy-dom ≤ 21.0.3 (high,
  GHSA-834v-8h66-3h79, GHSA-c8p4-j97h-3vg8). It is a test-only devDependency that parses only test
  fixtures, so it is not exploitable here; bump it to 21.0.4 anyway. In the site root, `npm audit
  --omit=dev` reports 4 moderate advisories in css-what → css-select → svgo → astro (build-time
  SVG optimisation of the site's own files, no untrusted input).

---

## Verified sound

Each of these was exercised, not just read.

**Access JWT (`worker/src/auth.ts`).** Tests `sound:` in `security.review.test.ts` use real RS256 keys
and a fake JWKS, on top of the engineer's suite.
- Only `alg: RS256` with a `kid` is accepted. Refused: `none`, HS256 keyed with the public JWK (alg
  confusion), PS256, `crit`, odd `typ`, signatures outside 2048–8192 bits, non-strict base64url,
  more or fewer than 3 segments, and tokens over 8 KB.
- `kid` is only a `Map` key (`../../evil` is just an unknown kid). An unknown kid refetches the JWKS
  at most once per 30 s per isolate (20 junk kids → ≤1 fetch). Keys older than 1 h are never used,
  even if the refetch fails. The JWKS URL derives only from a `*.cloudflareaccess.com` origin,
  `redirect: "manual"`, status must be 200, ≤ 64 KB, and keys must be RSA with `alg`/`use` absent or
  `RS256`/`sig`.
- `iss` must equal the team origin exactly (trailing slash and other teams refused). `aud` matches
  only exact strings (nested arrays refused). `exp` is required; `exp`, `nbf` and `iat` all get 60 s
  of skew. `email` must be a string (arrays, missing email and service tokens refused), and suffix
  tricks are refused.
- Duplicate `Cf-Access-Jwt-Assertion` headers (joined with `, `) fail to parse. The `CF_Authorization`
  cookie and `Cf-Access-Authenticated-User-Email` are ignored.
- Config is fail-closed: missing or malformed `TEAM_DOMAIN`/`POLICY_AUD`/`ALLOWED_EMAIL` → 401
  everywhere. A verifier exception counts as a failed check, never a pass.

**Bypasses (`wrangler dev`, real asset layer).**
- `run_worker_first: ["/api/*"]` and `authenticate()` run before any routing. `/api/health`,
  `/api//health`, `/api/../api/health`, `/api/%2e%2e/api/health`, `/api/health/`, and
  `HEAD`/`OPTIONS`/`TRACE`/`PATCH` all return 401 without credentials. `//api/health`, `/api%2Fhealth`
  and `/%61pi/health` get a 307 from the asset layer to the canonical `/api/health`, which then needs
  auth. `/API/health`, `/api` and unknown paths get the static SPA shell, which holds no data. The
  `_headers` CSP applies to the SPA fallback too. No open redirect (`//evil.example/x` →
  same-origin `/evil.example/x`).
- The static build (`app/dist`) holds only the shell, bundles, fonts, terrain SVGs and `_headers`.
  There are no source maps, and `.dev.vars` is gitignored and not in `dist`.
- The dev bypass needs `STUDIO_DEV_AUTH_BYPASS=1`, a ≥24-char token sent in the header, a loopback URL
  host, no forwarding headers, and no Access config at all. Verified: wrong or duplicate token → 401;
  `X-Forwarded-For` → 401; `Host: studio.alanjones.dev` → 401. Neither variable is in `wrangler.jsonc`
  (asserted by `test/config.test.ts`). In production the request URL is the studio hostname, so the
  bypass cannot apply even if the vars were added in the dashboard. The Vite proxy strips a
  client-sent token, and Vite 8's `allowedHosts` blocks DNS rebinding to the proxy.
- `workers_dev: false` and `preview_urls: false` are set explicitly, with no routes. DEPLOY.md adds
  Worker-level Access to cover any future hostname.

**CSRF / cross-origin (`wrangler dev`).** `Sec-Fetch-Site: cross-site` and `same-site` get 403 on
every API request. That covers a script on alanjones.dev (same site, Lax cookie sent) driving the
studio, so even SEC-01 cannot pivot into the studio. Writes with no `Origin`, `Origin: null` or a
foreign origin get 403, including the body-less `POST /api/publish/:pid/blobs|commit`. A `text/plain`
body gets 415. The API sends no CORS headers and answers `OPTIONS` with 401. Error messages that echo
input (`Unknown status "<img…>"`) are JSON with `nosniff` and a `default-src 'none'` CSP, and the client
renders them as text nodes.

**Studio XSS surface.** Every `innerHTML` and `html:` use in `app/src` was reviewed. They insert
app-authored icon SVG, constant strings, fixed option values (`choice()`), or the source highlighter's
output, which escapes all text and never builds attributes from input. Document titles, media
`originalName`/alt/caption/credit, slugs, diffs, history and error messages go in as text nodes or
attributes via `setAttribute`. The preview is an `srcdoc` frame with `sandbox="allow-same-origin"`
(no scripts, popups, forms or top navigation) under `script-src 'self'; img-src 'self' data: blob:`.
Raw HTML, SEC-01/02 payloads, `javascript:` links and meta refresh do nothing there, and nothing
can beacon out (`preview-sandbox.check.cjs`; `npm run csp-check` 12/12).

**Renderer URL and HTML policy (outside SEC-01/02).** Link and image schemes are allowlisted
(`http`/`https`/`mailto`/`tel`; images `http`/`https`). Case, entity, tab/newline and angle-bracket
tricks are refused. Block-level raw HTML is rebuilt from an allowlist (no `style`, no handlers, no
`svg`/`math`/`iframe`/`script`/`form`). The code-fence `lang` and title are escaped. KaTeX runs with
`trust: false`.

**Publishing (`worker/src/publish.ts`, `github.ts`).**
- Every tree path is built from a validated collection (fixed map), a slug matching
  `^[a-z0-9]+(?:-[a-z0-9]+)*$`, and 16-hex media ids with `\d{2,4}.(webp|jpg|png)` names. `../x`,
  `.github/workflows/x`, `a/b` and `%2e%2e` are refused (test `sound:`). Deletions come only from the
  document's own recorded path and `published_files` rows the studio wrote. Overwrites and deletes are
  guarded by the expected blob SHA (no clobbering hand-written files). Commits are fast-forward only.
- The commit holds only the frozen snapshot at the reviewed `baseVersion`, never originals
  (`media/<id>/orig` is never planned). `draft: true` / `published: false` are refused on the server.
- Redirect map entries are always internal paths built from validated slugs, so there is no open
  redirect.
- Token: sent only to `https://api.github.com` (or a loopback fake), never with redirects followed,
  never logged (`console.error` logs the error name only), never returned. GitHub's error *message*
  is relayed, which does not contain the token. The fine-grained token without Workflows permission
  cannot touch `.github/workflows/`.

**Media.** SVG and markup are refused by type and by content sniffing. Declared type, size and pixel
dimensions are checked against the bytes. Draft media is served only through the authenticated
Worker (unauthenticated → 401, verified) with the type from the record, `nosniff`,
`CSP: default-src 'none'; sandbox`, CORP same-origin and `Cache-Control: private`. Originals download
as attachments. R2 keys are `media/<16-hex>/<validated name>`, the bucket is private, and there is no
r2.dev URL (DEPLOY.md step 2).

**Resource limits.** Bodies are read with a running byte cap (JSON 2.2 MB, originals 30 MB,
derivatives 8 MB). Per-isolate limits apply to publish (60/min) and upload (240/min). Blob uploads
are batched within the 50-subrequest limit. JWKS refetches are throttled. Apart from SEC-07, the save
path stays within the CPU budget (frontmatter is parsed in about 5 ms for 900 KB of adversarial
YAML, and the word count switches to a linear estimate above 200 KB).

**Supply chain.** Runtime dependencies: `katex@0.19.1` (render), `prosemirror-*` (app: model 1.25.13,
view 1.44.4, state 1.4.4, transform 1.13.0, commands, history, inputrules, keymap, schema-list). The
Worker has no runtime npm dependencies. `npm audit --omit=dev` in `studio/` reports **0
vulnerabilities**. Both lockfiles are v3 with an `integrity` hash on every package (422 in studio,
509 at the root), all resolved from `registry.npmjs.org`. The CI workflow uses `npm ci` with
`contents: read` for the build job.

**Test suites.** `cd studio && npm test` passes (8 files, 142 tests).

---

## Resolution (fixes after the review, uncommitted working tree)

| ID | Fix | Regular tests |
|---|---|---|
| SEC-01 | Inline raw HTML and the Markdown around it are sanitized together through *slots*: a random marker per call (`ssm` + 128 random bits), substituted by the sanitizer only in text runs, each at most once; otherwise the HTML is shown as text. C0 controls and DEL are stripped from every decoded text and attribute value, and from `escapeText`/`escapeAttr`. | `packages/render/test/sanitize.test.ts` "SEC-01": a fuzz test (every entity form of 0x00-0x1F and 0x7F, raw controls, each in every text and attribute position, around rendered Markdown), checked in Chromium's parsed DOM |
| SEC-02 | Only attributes declared in a component's spec reach `render()`; values that fail `values`/`pattern` are dropped; `layoutClass` escapes. The Worker's prepare runs `publishErrors()` (`packages/render/src/publishcheck.ts`, the same code as the studio's checks), and commit runs it again on the frozen Markdown. | sanitize.test.ts "SEC-02" (every attribute of every component); `worker/test/publish.test.ts` server-side validation |
| Backstops | `astro.ts` throws on error-level diagnostics except in `astro dev`. `public/_headers` sets a hash-based CSP, and a build integration verifies the hashes. | `packages/render/test/astro.test.ts`; `studio/scripts/site-csp-check.cjs`: 74/74, 0 violations, 26 screenshots pixel-identical |
| SEC-03 | `trustedCollections` is removed. `pages` are sanitized with a `pages` profile: `span` `class="swatch"` and `style="background:#hex"` (or `--swatch:#hex`) only. Removed HTML is now an *error* worded "HTML removed from the published page (it stays visible in the public repository source)". The built site is byte-identical to the previous build. | sanitize.test.ts "SEC-03"; `app/test/publish-client.test.ts` |
| SEC-04 | `src/content.config.ts` `safeUrl` refine on `link.href`, `currentlyItem.href` and `photo.src`. In the studio, `validateFields` checks every `href`/`src`/`url` at any depth; the Worker checks the same through `publishErrors`. | publish-client.test.ts, publishcheck.test.ts, publish.test.ts |
| SEC-05 | The publish checks warn about each HTML comment and `[Draft…]` placeholder with its line number: "…is not shown on the site, but this text will be public in the repository". | publish-client.test.ts, publishcheck.test.ts |
| SEC-06 | Strict walk: nothing after IEND, EOI or the RIFF size; PNG and WebP chunk allowlists; JPEG walked through the entropy-coded data to EOI, with an APPn allowlist. Unknown blocks or trailing data count as private metadata (422 `metadata_present`). | `worker/test/imagemeta.test.ts`, media.test.ts, browser exif tests (real encoders) |
| SEC-07 | `wordCount` (`packages/render/src/words.ts`) is linear, using next-index tables. It is shared by the app and the Worker, and equivalent to the old regex chain (3,000-case random comparison). | words.test.ts (1 MB inputs); security.test.ts (`derive` on 60 KB of `](` < 10 ms) |
| SEC-08 | Emails are compared ASCII-only: A-Z lowercased by hand, and non-ASCII refused (token and `ALLOWED_EMAIL`). | auth.test.ts (KELVIN SIGN, U+0130, U+017F, fullwidth, IDN) |
| SEC-09 | `/new/:collection` creates a document only after an in-app link click. A load, back/forward or an external link shows a "Start writing" button. | router.test.ts, new-route.test.ts |
| Info | Page slugs `media`, `terrain`, `rss`, `rss-xml`, `404`, `robots` and `sitemap` are reserved. The `notes`/`projects`/`workbench` pages can be published but not renamed to or from. happy-dom is 21.0.4 (`npm audit`: 0). | publishcheck.test.ts, publish-client.test.ts |

`public-xss.poc.mts`: 0/3 payloads execute. SEC-02 and SEC-03 are blocked by the publish gate and fail `astro build`.

