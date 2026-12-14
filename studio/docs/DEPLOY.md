# Deploying Survey Studio (Phase F runbook)

Exact steps to put the studio on `studio.alanjones.dev` behind Cloudflare Access, and to prepare the
public site's Worker. Nothing here has been run yet: Phase F prepared the code and config only.

**Rules for whoever runs this**

- Create and change only resources named `alanjones-…` (docs/STUDIO_DECISIONS.md §11). The account
  hosts unrelated projects. **Never modify, re-policy or delete the existing `sojourness` Access
  applications**, or any Worker, D1 database, R2 bucket or Access app not named `alanjones-…`.
  Listing them read-only is fine.
- Alan approves each `[APPROVAL]` step. Nothing here needs a paid plan: Workers Free, D1 Free, R2
  (free tier, already purchased), Zero Trust Free (already set up).
- No real email, AUD tag, team name, account id or token goes into the repository. They live in
  the Worker's dashboard settings and secrets.

## What is being deployed

| Piece | Name | Where it is defined |
|---|---|---|
| Studio Worker (app + API) | `alanjones-studio` | `studio/worker/wrangler.jsonc` |
| D1 database | `alanjones-studio` (binding `DB`) | same; migrations in `studio/worker/migrations/` |
| R2 bucket (private) | `alanjones-studio-media` (binding `MEDIA`) | same |
| Access application(s) | `alanjones-studio` (self-hosted, `studio.alanjones.dev`) plus the one Worker-level Access creates | dashboard |
| Public site Worker | `alanjones-site` | `wrangler.jsonc` at the repository root (launch cutover only) |

### How the studio is protected

1. **Edge:** Worker-level Access on `alanjones-studio` (covers every hostname the Worker ever gets)
   and a self-hosted Access application on `studio.alanjones.dev`, each with one Allow policy:
   Alan's email, nothing else. Unauthenticated browsers never reach the Worker.
2. **Worker:** every request that reaches the Worker, whatever its path, must carry a valid
   `Cf-Access-Jwt-Assertion`: RS256 signature from the team's JWKS, `iss` = `TEAM_DOMAIN`,
   `aud` ∋ `POLICY_AUD`, inside `exp`/`nbf`/`iat` (60 s skew), `email` = `ALLOWED_EMAIL`
   (`studio/worker/src/auth.ts`). Missing config, unreachable JWKS or any doubt: 401. The
   `CF_Authorization` cookie is never read (header only), and identity headers sent by the
   client are ignored.
3. **No second door:** `workers_dev: false`, `preview_urls: false`, no routes in the file. The
   dev bypass needs dev-only vars that are not in `wrangler.jsonc` (a test enforces this), a
   loopback URL, and *no* Access config, so it cannot apply to the deployed Worker.
4. **Browser hardening:** a strict CSP and security headers on every response (the app via the
   generated `_headers` file, the API via the Worker); cross-site requests refused by
   `Sec-Fetch-Site`; writes need a same-origin `Origin` and a JSON (or image) body; per-isolate
   rate limits on publish and upload.

**The SPA shell.** Static assets (index.html, JS, CSS, fonts) are served without running the Worker
(`run_worker_first: ["/api/*"]`), so the Worker does not itself check the JWT for them. That is
deliberate: the shell holds no data (the source is public on GitHub anyway; `npm run scan` proves
no secrets or private emails are in it), and Access at the edge covers every path including
the shell. Every byte of private data comes from `/api/*`, where the Worker verifies the JWT
itself. Running the Worker first for everything would make each asset a billed Worker request and
a 429 risk on the free plan for no protection gain.

### Config the Worker needs (none of it in the repository)

| Name | Kind | Value |
|---|---|---|
| `TEAM_DOMAIN` | Variable (text) | `https://<team>.cloudflareaccess.com`. Must be a `*.cloudflareaccess.com` origin or the Worker refuses everything. |
| `POLICY_AUD` | Variable (text) | The AUD tag of the Access app whose token reaches the Worker. If both the Worker-level app and the hostname app exist, give both, comma-separated (at most 4). |
| `ALLOWED_EMAIL` | **Secret** | Alan's sign-in email. Exactly one address. |
| `GITHUB_TOKEN` | **Secret** | Fine-grained token, Contents read/write on this repository only (`PUBLISHING.md`). Alan adds it. |

`wrangler.jsonc` sets `keep_vars: true` so dashboard variables survive `wrangler deploy`, and does
not list these names (a placeholder there would overwrite the real value on every deploy).

## 0. Preflight (local, no Cloudflare access)

```sh
cd studio
npm ci
npm test                                   # render, prototypes, app, worker suites
npx vitest run --config review/vitest.config.ts
npm run build                              # app build + _headers + bundle scan (fails on secrets)
node app/scripts/csp-check.cjs             # built app under the real CSP in Chromium: 0 violations
SCAN_FORBID="<Alan's sign-in email>" npm run scan   # that email is in no bundle and no tracked file
cd .. && npm run check && npm run build && cd studio && npm run scan   # public site too
```

Wrangler needs the account: `export CLOUDFLARE_ACCOUNT_ID=<account id>` and
`export CLOUDFLARE_API_TOKEN=<token>` (in an agent session where the proxy injects the token, any
placeholder value works). Run every `wrangler` command from `studio/worker` (it has its own
`wrangler.jsonc`; from the repository root wrangler would pick up the public site's file).

Read-only checks that the names are free (and that nothing else will be touched):

```sh
cd studio/worker
npx wrangler whoami
npx wrangler d1 list            # no alanjones-studio yet
npx wrangler r2 bucket list     # no alanjones-studio-media yet
```

## 1. D1 `[APPROVAL]`

```sh
npx wrangler d1 create alanjones-studio
```

Put the printed `database_id` into `studio/worker/wrangler.jsonc` (replacing the zero
placeholder). A D1 id is not a credential (it is useless without an API token for the account),
but the repository is public and the house rule is no real ids in it: deploy from a working tree
with the id filled in and leave that line uncommitted, unless Alan decides to commit it
(`test/config.test.ts` accepts any UUID there).

Apply the migrations (`0001_init.sql`, `0002_media_publish.sql`):

```sh
npx wrangler d1 migrations apply alanjones-studio --remote
npx wrangler d1 migrations list alanjones-studio --remote     # both applied
```

## 2. R2 `[APPROVAL]`

```sh
npx wrangler r2 bucket create alanjones-studio-media
npx wrangler r2 bucket dev-url get alanjones-studio-media      # must say the r2.dev URL is disabled
npx wrangler r2 bucket domain list alanjones-studio-media      # must be empty
```

Never enable public access, an r2.dev URL or a custom domain on this bucket. Media reaches
browsers only through the authenticated Worker.

## 3. First deploy (unreachable until step 5) `[APPROVAL]`

```sh
cd studio && npm run build && cd worker
npx wrangler deploy
```

Check the output: it must list the `DB`, `MEDIA` and `ASSETS` bindings and **no** workers.dev URL
and no routes. With `workers_dev` and `preview_urls` false and no custom domain, the Worker has no
public address yet. Without `TEAM_DOMAIN`/`POLICY_AUD`/`ALLOWED_EMAIL` its API answers 401 to
everything anyway.

## 4. Access `[APPROVAL]`

Zero Trust already exists in this account. **Read the team domain**, don't create a new one:
dashboard → Zero Trust → Settings → Custom pages (or Team and resources) → team domain
`<team>.cloudflareaccess.com`. Or by API (needs Access organisation read):

```sh
curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/access/organizations" | jq -r .result.auth_domain
```

Identity provider: Zero Trust → Integrations → Identity providers. Use what exists (One-time PIN
is the simplest; the Cloudflare IdP restricted to account members also works). Don't change
settings other apps rely on.

**4a. Self-hosted application** (dashboard → Zero Trust → Access → Applications → Add → Self-hosted):

- Name `alanjones-studio`; domain `studio.alanjones.dev`, path empty (whole host).
- Policy: name `alanjones-studio-allow-alan`, Action **Allow**, Include **Emails** = Alan's
  address. No other rules, no "Everyone", no service-token or bypass policies.
- Session duration 24 hours (or up to 1 week if Alan prefers fewer sign-ins).
- Cookie settings: HttpOnly on, Binding cookie on, SameSite **Lax**.
- App launcher: hidden. CORS: none (the studio is same-origin).
- Save, then copy the **Application Audience (AUD) tag** from the app's Overview.

The same through the API (shape per the Access API reference; check field names against the
current docs before running):

```sh
API="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/access"
H=(-H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json")
POLICY_ID=$(curl -s "${H[@]}" -X POST "$API/policies" -d '{"name":"alanjones-studio-allow-alan","decision":"allow","include":[{"email":{"email":"<ALAN_EMAIL>"}}]}' | jq -r .result.id)
curl -s "${H[@]}" -X POST "$API/apps" -d "{\"name\":\"alanjones-studio\",\"type\":\"self_hosted\",\"domain\":\"studio.alanjones.dev\",\"session_duration\":\"24h\",\"app_launcher_visible\":false,\"http_only_cookie_attribute\":true,\"enable_binding_cookie\":true,\"same_site_cookie_attribute\":\"lax\",\"policies\":[{\"id\":\"$POLICY_ID\",\"precedence\":1}]}" | jq '{id: .result.id, aud: .result.aud, domain: .result.domain}'
```

Type `<ALAN_EMAIL>` at run time; don't save that command line in a file in the repository.

**4b. Worker-level Access**: Workers & Pages → `alanjones-studio` → Settings → Domains & Routes →
Cloudflare Access → Enable. This protects every hostname the Worker ever gets (a re-enabled
workers.dev or preview URL included). It creates an Access application for the Worker and may set
`TEAM_DOMAIN` and `POLICY_AUD` variables on it. Open that application in Zero Trust → Access →
Applications and make its policy the same single-email Allow policy (`alanjones-studio-allow-alan`).
Rename it `alanjones-studio-worker` if the dashboard allows.

**4c. Worker config**: Workers & Pages → `alanjones-studio` → Settings → Variables and Secrets:

- `TEAM_DOMAIN` (Text): `https://<team>.cloudflareaccess.com`.
- `POLICY_AUD` (Text): the AUD of the self-hosted app from 4a, a comma, and the AUD of the
  Worker-level app from 4b (`<aud-4a>,<aud-4b>`). Both apps carry the same one-email policy; the
  Worker still checks the email.
- Then the secret, from `studio/worker`:

```sh
npx wrangler secret put ALLOWED_EMAIL       # type Alan's email at the prompt
```

`wrangler secret put` applies at once (it creates a new version); variables edited in the dashboard
deploy when saved. `keep_vars` keeps them across later `wrangler deploy` runs.

**4d. GitHub token**: Alan creates the fine-grained token (`PUBLISHING.md`, "Setting up") and adds
it in the same dashboard page as a **Secret** named `GITHUB_TOKEN`, or with
`npx wrangler secret put GITHUB_TOKEN`. Nobody else sees or handles it.

## 5. Custom domain `[APPROVAL] [DNS]`

Only after step 4 (Access in place first). Workers & Pages → `alanjones-studio` → Settings →
Domains & Routes → Add → **Custom domain** → `studio.alanjones.dev`. Cloudflare creates the
proxied DNS record and the certificate. Don't add it to `wrangler.jsonc` yet; once stable,
`"routes": [{ "pattern": "studio.alanjones.dev", "custom_domain": true }]` can be added so a
redeploy from a clean checkout can't drop it (update `test/config.test.ts` at the same time).

## 6. Post-deploy bypass tests (curl, logged out)

Every one of these must hold before any real writing goes in.

```sh
S=https://studio.alanjones.dev
# 1. The app and the API need Access: a redirect to <team>.cloudflareaccess.com, or 403. Never 200.
curl -s -o /dev/null -w "%{http_code} %{redirect_url}\n" $S/
curl -s -o /dev/null -w "%{http_code} %{redirect_url}\n" $S/api/health
curl -s -o /dev/null -w "%{http_code} %{redirect_url}\n" "$S/api/export?format=json"
# 2. A forged JWT and client identity headers change nothing (still the Access redirect / 403).
FORGED="eyJhbGciOiJSUzI1NiIsImtpZCI6IngifQ.eyJlbWFpbCI6ImFAYi5jIn0.$(printf 'x%.0s' {1..342})"
curl -s -o /dev/null -w "%{http_code}\n" -H "Cf-Access-Jwt-Assertion: $FORGED" -H "Cf-Access-Authenticated-User-Email: x@example.com" $S/api/documents
curl -s -o /dev/null -w "%{http_code}\n" -H "Cookie: CF_Authorization=$FORGED" $S/api/documents
# 3. No workers.dev address. Find the account subdomain, then expect no answer from the Worker
#    (DNS failure or Cloudflare's "no such Worker"/disabled error, never the studio).
SUB=$(curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" | jq -r .result.subdomain)
curl -s -o /dev/null -w "%{http_code}\n" https://alanjones-studio.$SUB.workers.dev/api/health
# 4. No preview URLs: versions exist, but no <version>-alanjones-studio.<sub>.workers.dev answers.
npx wrangler versions list | head -20
curl -s -o /dev/null -w "%{http_code}\n" "https://<first 8 chars of a version id>-alanjones-studio.$SUB.workers.dev/api/health"
```

Expected: 1–2 print `302` with an `https://<team>.cloudflareaccess.com/...` redirect (or `403`);
3–4 print an error status (not 200) or fail to resolve; nothing ever returns studio JSON.

**5. The Worker's own check, behind Access** (proves the JWT/email check at the origin, not
only at the edge). Create a temporary service token (Zero Trust → Access → Service credentials,
name `alanjones-studio-test`, 24 h) and a temporary policy on the `alanjones-studio` app: Action
**Service Auth**, Include **Service Token** = that token. Then:

```sh
curl -s -w "\n%{http_code}\n" -H "CF-Access-Client-Id: <id>" -H "CF-Access-Client-Secret: <secret>" $S/api/health
# Access lets it through, but the token has no email: the Worker must answer 401
# {"error":"unauthenticated","message":"Sign in to use the studio."}
curl -sI -H "CF-Access-Client-Id: <id>" -H "CF-Access-Client-Secret: <secret>" $S/ | grep -i -E "content-security-policy|x-frame-options|strict-transport"
# the shell's security headers are present
```

**Delete the service-token policy and the service token straight after.** (If `POLICY_AUD` lists
only one app and this test returns 401 for every real login too, the token reaching the Worker
belongs to the other app: add its AUD.)

**6. In a browser:** sign in as Alan: the studio loads, documents list, a save works (DevTools →
Network: `PUT …/draft` 200). Console: no CSP errors. Sign in with any other email: Access refuses
it. In a private window, `https://studio.alanjones.dev/api/documents` goes to the Access login.

## 7. Import the site's existing content into remote D1 `[APPROVAL]`

Optional, once: brings the published notes, projects, workbench and pages into the studio as
published documents (exact bytes; `scripts/seed.ts` verifies each). It contains only content
already public in `src/content/`, no drafts. Run on the freshly migrated, still-empty database:

```sh
cd studio/worker
npx wrangler d1 export alanjones-studio --remote --output=/tmp/alanjones-studio-before-import.sql  # safety copy
node scripts/seed-sql.mjs /tmp/alanjones-studio-seed.sql     # local only: seeds a throwaway D1 and exports it
npx wrangler d1 execute alanjones-studio --remote --file=/tmp/alanjones-studio-seed.sql
npx wrangler d1 execute alanjones-studio --remote --command="SELECT collection, count(*) AS n FROM documents GROUP BY collection"
```

Expect 14 documents today (notes 5, pages 7, projects 1, workbench 1). Verified locally against a
fresh migrated D1 (29 statements, "No migrations to apply" afterwards). If it fails half-way,
restore with Time Travel (below) or drop and recreate the database and re-run steps 1 and 7.
Images in the published content are already in the repository; there is no media to import.

## 8. Backups

`BACKUP.md`: nightly `wrangler d1 export alanjones-studio --remote` and R2 copy into a private
repository, with tokens scoped to this database and bucket only.

## Rollback

- **Studio misbehaves after a deploy:** `npx wrangler rollback` (previous version) or
  `npx wrangler versions list` then `npx wrangler versions deploy <id>@100%`.
- **Take the studio offline at once:** Workers & Pages → `alanjones-studio` → Settings → Domains &
  Routes → remove `studio.alanjones.dev`. Access, data and secrets stay; re-adding the domain
  restores it. (The public site does not depend on the studio.)
- **Bad data (e.g. a botched import):** D1 Time Travel, 7 days on Free:
  `npx wrangler d1 time-travel info alanjones-studio` then
  `npx wrangler d1 time-travel restore alanjones-studio --timestamp=<RFC3339 before the change>`.
  Or `wrangler d1 execute alanjones-studio --remote --file=<export>` into a recreated database.
- **Suspected credential exposure:** delete the GitHub token on GitHub (publishing stops), revoke
  Access sessions (Zero Trust → My Team → Users → Alan → Revoke), rotate `ALLOWED_EMAIL` only if
  the address itself changed.
- **Removing everything:** remove the custom domain, delete the `alanjones-studio` Access apps and
  policy (by name, never others), `npx wrangler delete` (from `studio/worker`), then the D1
  database and bucket after a final export. Never delete by pattern.

## Public site Worker (launch cutover only)

`wrangler.jsonc` at the repository root defines `alanjones-site`: assets-only (`./dist`, Astro's
404 page), `workers_dev: true` until the cutover so the build can be checked on its workers.dev
URL, `preview_urls: false`. Checked locally with `wrangler dev`: `/`, `/notes/`, `/about/`,
`/rss.xml` 200, `/notes` 307 to `/notes/`, unknown paths 404 with the site's 404 page. The cutover
itself is docs/INFRA_RESEARCH.md §3 Phase 6; GitHub Pages keeps serving until then:

```sh
npm run build && (cd studio && npm run scan)
node studio/node_modules/wrangler/bin/wrangler.js deploy -c wrangler.jsonc   # from the repository root
```

After the Custom Domains `alanjones.dev` and `www.alanjones.dev` are attached and traffic is
stable, set `"workers_dev": false` and redeploy.

**Security headers.** `public/_headers` (copied to `dist/_headers`) gives every path a CSP:
`default-src 'none'`, scripts from `'self'` plus two inline scripts by sha256 hash (the homepage's
legacy hash redirect and the terrain plate's pre-paint script), `style-src 'self' 'unsafe-inline'`,
same-origin images, fonts and fetches, `frame-ancestors 'none'`. It also sends nosniff,
Referrer-Policy, X-Frame-Options, Permissions-Policy and HSTS. `astro build` re-hashes every
inline script in `dist/` and fails if `_headers` does not allow it
(`src/integrations/csp-check.mjs`), so editing an inline script means updating the hash it
prints. Check in a browser before the cutover:

```sh
npm run build && node studio/scripts/site-csp-check.cjs [--baseline <previous dist>]
```

This visits every page, `/rss.xml` and the 404 page at 1440 and 390 px. It also drives terrain
Explore and Relief (WebGL), fails on any CSP violation or console error, and with `--baseline`
compares full-page screenshots pixel for pixel. Cross-Origin-Opener-Policy is deliberately not
sent: the site opens no windows, and in headless Chromium the header changed anti-aliasing on
the terrain plate, which would break that comparison.

## Rate limiting

The Workers Free plan has no built-in per-route limits. What protects the studio:

- Access in front: nobody but Alan reaches the Worker at all.
- Per-isolate limits in the Worker (`src/limits.ts`): 60 publish requests and 240 upload requests
  per minute per isolate, then 429 with `Retry-After`. Cheap, but not global: each isolate counts
  on its own.
- JWKS refetches for unknown key ids are limited to one per 30 s, so junk tokens can't make the
  Worker hammer the certs endpoint.
- D1's daily free limits cap the worst case; nothing is billed beyond Free.

If a global limit is ever wanted: Cloudflare WAF rate-limiting rules (one rule is included on Free,
on the zone) on `studio.alanjones.dev/api/*`, or the Workers rate-limit binding.

## Residual risks

- Static assets are protected by Access at the edge only (see "The SPA shell"); they hold no data.
- `style-src 'unsafe-inline'` is needed (the preview frame's site CSS and KaTeX's inline styles).
  Script is fully locked down, so this allows CSS injection at worst, not script.
- The per-isolate limiter is best effort.
- `keep_vars: true` keeps any variable added in the dashboard; check Settings → Variables after
  changes. The dev bypass stays off whenever any Access setting is present.
- If the Access policy is ever widened (another email, "Everyone"), the Worker's email check still
  refuses other identities; keep `ALLOWED_EMAIL` to exactly Alan.
