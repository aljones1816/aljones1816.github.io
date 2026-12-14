# Infrastructure research: Cloudflare hosting for alanjones.dev and the studio

Researched 2026-12-14 for `docs/STUDIO_SPEC.md` §18, §19, §21 and `docs/STUDIO_DECISIONS.md` (decisions 2–5).
Nothing has been provisioned. Nothing here has been committed by the researcher.

> **How this was verified (read first).** This research session could not open
> `developers.cloudflare.com` directly: the session's network policy blocks the host, so pages could
> not be fetched. All Cloudflare facts below come from web-search results scoped to
> `developers.cloudflare.com` and `cloudflare.com`. Those results quote and summarise the official pages,
> and several carry 2026 page dates (for example, Workers limits dated Jul 2026 and Workers pricing dated
> Oct 2026). Each fact cites the official URL the search returned. Re-check the pages marked
> **[UNVERIFIED]** in a browser before relying on them. Re-check every number on the pricing and limits
> pages before provisioning (spec §18). This takes about 10 minutes.

---

## 1. Recommendation (short)

1. **Move alanjones.dev DNS to Cloudflare (full setup, Free zone plan).** This is effectively required.
   - Workers Custom Domains need an active Cloudflare zone.
   - An Access application on a custom hostname needs the domain on Cloudflare.
   - Partial (CNAME) setup, the only way to avoid the nameserver change, is Business/Enterprise only.
   - Move DNS early and keep the GitHub Pages records unchanged, so the site doesn't move. Cut the site over later, at launch (decision 1).
2. **Public site: an assets-only Worker** (Workers with static assets, no Worker script) serving Astro's `dist/`.
   - Cloudflare now tells new projects to use Workers, not Pages.
   - Static-asset requests are free and unlimited.
   - Deploy with **Workers Builds** connected to the GitHub repo, so no Cloudflare API token is stored in GitHub. A publish commit triggers a rebuild.
3. **Studio: one Worker with static assets (React SPA) plus an API under `/api/*`** on `studio.alanjones.dev`.
   - Bindings: D1 and R2.
   - Set `workers_dev = false` and `preview_urls = false`.
   - Protect it with Cloudflare Access (Worker-level Access plus a self-hosted app on the hostname) and an allow policy for one email.
   - **Every `/api/*` request must validate `Cf-Access-Jwt-Assertion` with `jose`.** `ctx.access` is *not* available to Workers that have static assets.
4. **Resize images and strip EXIF client-side** (canvas re-encode in the browser) before upload.
   - The Workers Free plan allows 10 ms CPU per request, which is too little for image processing.
   - Avoid Cloudflare Images.
5. **Backups:** a scheduled GitHub Action in a **separate private repo** runs `wrangler d1 export --remote` and copies R2 with `rclone`. D1 Time Travel (7 days on Free) is a secondary safety net only.
6. **Expected cost: $0/month.**
   - **Two steps require a payment method on file, even though both are $0 at Alan's scale:**
     - enabling **R2**
     - choosing the **Zero Trust Free** plan for Access
   - **Alan must approve both before anything is provisioned.**
   - Do not upgrade to Workers Paid ($5/month minimum). Do not enable paid Images or Zero Trust pay-as-you-go.

---

## 2. Findings

### 2.1 Static hosting: Workers with static assets vs Pages

**Cloudflare's current recommendation is Workers.**
- The Pages docs tell readers to "Start new projects with Workers" (https://developers.cloudflare.com/pages/, https://developers.cloudflare.com/pages/get-started/).
- Workers best practices: "Use Workers instead of Pages for new projects. Pages continues to work, but new features and optimizations are focused on Workers." (https://developers.cloudflare.com/workers/best-practices/workers-best-practices/)
- C3 creates Workers projects unless you pass `--platform=pages` (https://developers.cloudflare.com/pages/get-started/c3/).
- Migration guide: https://developers.cloudflare.com/workers/static-assets/migration-guides/migrate-from-pages/

**Astro static output on Workers.**
- A Wrangler config with `assets.directory = "./dist"` and no `main` is enough. No adapter is needed for fully prerendered output.
- `not_found_handling: "404-page"` serves Astro's 404 page.
- Source: https://developers.cloudflare.com/workers/framework-guides/web-apps/astro/

**Studio SPA plus API in one Worker.**
- `assets.not_found_handling = "single-page-application"` provides the SPA fallback.
- `run_worker_first = ["/api/*"]` sends API routes to the Worker script. This needs Wrangler 4.20 or later.
- Sources: https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/, https://developers.cloudflare.com/workers/static-assets/binding/

**Free-tier limits (static hosting)**

| Item | Workers Free | Source |
|---|---|---|
| Static-asset requests | Free and unlimited; only requests that invoke the Worker script are billed or counted | https://developers.cloudflare.com/workers/platform/pricing/ , https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/ |
| Asset files per Worker version | 20,000 (Paid: 100,000) | https://developers.cloudflare.com/workers/platform/limits/ , https://developers.cloudflare.com/changelog/post/2025-09-02-increased-static-asset-limits/ |
| Max size per asset file | 25 MiB | https://developers.cloudflare.com/workers/platform/limits/ |
| Worker requests | 100,000/day, reset 00:00 UTC; over the limit returns error 1027 | https://developers.cloudflare.com/workers/platform/limits/ |
| Workers Builds (CI) | 3,000 build minutes/month, 1 concurrent build, 20-min timeout | https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/ |
| Pages (for comparison) | 500 builds/month, 1 concurrent build, 20,000 files, 25 MiB/file | https://developers.cloudflare.com/pages/platform/limits/ |

At ~15 pages and a few MB, the site is far inside every limit.
- **[UNVERIFIED]** Whether requests that serve only static assets count toward the 100,000/day Worker request limit. The docs say asset requests are "free and unlimited", and an assets-only Worker has no script to invoke. So this should not matter.
- With `run_worker_first`, requests over the limit get 429 instead of falling back to assets (https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/). This is a reason not to use `run_worker_first` on the public site.

**Deploying from GitHub**

Option A: **Workers Builds** (recommended for the public site).
- Steps: Workers & Pages → Worker → Settings → Builds → Connect. This installs the Cloudflare GitHub App (once).
- Set the root directory, build command (`npm run build`) and deploy command (default `npx wrangler deploy`).
- A monorepo can attach several Workers to one repo, each with its own root directory and watch paths. A push builds only the Workers whose paths changed.
- The Worker name in the dashboard must match `name` in the Wrangler file.
- Sources: https://developers.cloudflare.com/workers/ci-cd/builds/ , https://developers.cloudflare.com/workers/ci-cd/builds/configuration/ , https://developers.cloudflare.com/workers/ci-cd/builds/advanced-setups/

Option B: **GitHub Actions with `cloudflare/wrangler-action`**.
- Requires an account API token with the "Edit Cloudflare Workers" template, scoped narrowly, plus `CLOUDFLARE_ACCOUNT_ID`.
- Both are stored as repository secrets. Source: https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/
- Changing routes or custom domains during deploy also needs Workers Routes Write on the zone (https://developers.cloudflare.com/workers/authorization/workers/).
- Downside for this project: the repo is public, so a deploy token in its secrets is a higher-value target. Workers Builds avoids the token.

Either way, the studio's "publish = commit" (decision 4) triggers the rebuild automatically.

### 2.2 Custom domains and DNS

**Can a Worker serve a domain whose DNS is not on Cloudflare? No.**
- Workers Custom Domains and Routes both require an active Cloudflare zone. Routes also need a proxied DNS record.
- You cannot create a Custom Domain on a hostname that already has a CNAME record.
- Limits: 100 custom domains per zone.
- Sources: https://developers.cloudflare.com/workers/configuration/routing/custom-domains/ , https://developers.cloudflare.com/workers/configuration/routing/routes/

**Pages (for completeness).**
- A *subdomain* on external DNS can CNAME to `<project>.pages.dev`. Add the domain in Pages first, or you get a 522 error.
- The *apex* (`alanjones.dev`) must be a zone on the same Cloudflare account.
- Source: https://developers.cloudflare.com/pages/configuration/custom-domains/
- So even Pages cannot serve the apex without moving DNS.

**Access on a custom hostname** requires "an active domain on Cloudflare" with full or partial (CNAME) setup (https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/).

**Partial (CNAME) setup is not on the Free plan.**
- Availability: Free No, Pro No, Business Yes, Enterprise Yes.
- Source: https://developers.cloudflare.com/dns/zone-setups/partial-setup/

**Conclusion: move alanjones.dev to a Cloudflare full setup** (nameserver change) on the Free zone plan.
- Cloudflare's plans page says you can start free with no credit card (https://www.cloudflare.com/plans/).
- **[UNVERIFIED]** That onboarding a Free *zone* asks for no payment method. This is expected; confirm in the dashboard.

**Moving DNS (full setup), per Cloudflare's docs**

Sources: https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/ , https://developers.cloudflare.com/fundamentals/manage-domains/add-site/ , https://developers.cloudflare.com/dns/zone-setups/reference/dns-quick-scan/

1. Dashboard: **Domains → Onboard a domain**. Enter the apex, choose how to import DNS records, then choose the Free plan.
2. Quick scan is best-effort. It only checks common names and can miss DKIM selectors and custom hostnames. **Before changing nameservers, compare every record against the current provider and add any that are missing.**
3. Set mail records to **DNS only (grey cloud)**: MX, mail A records, SPF/DMARC/DKIM TXT. Mail traffic cannot be proxied.
4. **DNSSEC:** if enabled, remove the DS record at the registrar *before* changing nameservers, or the domain can go unreachable.
   - Wait 24 h, or at least 1–1.5× the DS record's TTL (https://developers.cloudflare.com/registrar/get-started/transfer-domain-to-cloudflare/, https://developers.cloudflare.com/learning-paths/dns-best-practices/concepts/phase-1/).
   - Re-enable DNSSEC in Cloudflare after activation.
5. At the registrar, replace the nameservers with the two Cloudflare assigns, copied exactly.
   - The registrar can take up to 24 h. Activation is usually minutes; propagation can take up to 48 h.
   - Cloudflare emails Alan when the zone is Active.
6. Verify with `dig NS alanjones.dev @1.1.1.1` and `dig alanjones.dev MX +short`.

**Downtime and cutover from GitHub Pages**
- **Move DNS and move the site as two separate steps.**
- Step 1, the DNS move: copy the current GitHub Pages records unchanged and leave them **DNS only**.
  - Apex A records: 185.199.108.153, 185.199.109.153, 185.199.110.153, 185.199.111.153 (https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site).
  - The `www` CNAME to `aljones1816.github.io`.
  - Because the answers are identical, the nameserver change causes no site downtime.
  - **[UNVERIFIED]** Assumption from general knowledge: proxying (orange cloud) GitHub Pages can interfere with GitHub's certificate issuance. Leave these records grey.
- Step 2, cutover at launch: verify the new site on the Worker's `workers.dev` URL first. Then:
  1. delete the GitHub apex A records and the `www` CNAME;
  2. add Workers Custom Domains for `alanjones.dev` and `www.alanjones.dev`. Cloudflare creates the DNS records and issues the certificate.
  - **[UNVERIFIED]** Expect a short window (seconds to a few minutes) while the certificate issues. Do it at a quiet time.
- After the cutover, remove the custom domain from the repo's GitHub Pages settings and disable Pages.
  - GitHub warns to update DNS before removing the domain, to avoid domain takeover. Keep any GitHub Pages domain-verification TXT record (https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/verifying-your-custom-domain-for-github-pages).
- Rollback: re-add the four A records and the `www` CNAME, then remove the Custom Domains.

### 2.3 Cloudflare Access (Zero Trust)

**Free plan, users and payment method**
- Zero Trust is free for **up to 50 users**. Pay-as-you-go is $7/user/month (https://www.cloudflare.com/plans/sase-zero-trust/ ; https://www.cloudflare.com/sase/products/access/).
- **A payment method is required even for the Free plan:** "If you chose the Zero Trust Free plan, this step is still needed but you will not be charged." (Cloudflare One getting-started FAQ: https://developers.cloudflare.com/cloudflare-one/faq/getting-started-faq/ ; https://developers.cloudflare.com/cloudflare-one/setup/)
- Seats are consumed by users who authenticate. One allowlisted email uses one seat.
- **[UNVERIFIED]** A community thread claims the free checkout authorises charges beyond the allowance. Not official. With a one-email allow policy, other people cannot authenticate, so they cannot consume seats.

**Self-hosted app on a custom subdomain.**
- Yes, Access can protect a self-hosted app on a custom subdomain, but only on a domain in an active Cloudflare zone, full or partial setup (https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/).
- Since partial setup is Business-only, the DNS move is needed.
- Without an Access app, a published application "will be available to anyone on the Internet".

**`workers.dev` and preview URLs**
- **One-click Access** (Worker → Settings → Domains & Routes → Enable Cloudflare Access) protects the `workers.dev` and Preview URLs. It also sets `POLICY_AUD` and `TEAM_DOMAIN` variables (https://developers.cloudflare.com/changelog/post/2025-10-03-one-click-access-for-workers/).
- **Worker-level Access** (Aug 2026) attaches the policy to the Worker itself, so "every associated domain and preview URL stays protected even when routes or domains change". It can also make all Workers private by default (https://developers.cloudflare.com/changelog/post/2026-08-14-workers-access/ ; https://developers.cloudflare.com/workers/configuration/cloudflare-access/).
- Defence in depth: still disable the `workers.dev` and preview URLs (see below).

**Identity providers**
- **New** Zero Trust organisations now get the **Cloudflare identity provider** (log in with a Cloudflare account) by default, with "Restrict to account members" enabled. **One-time PIN is no longer added automatically** but can be added under Zero Trust → Integrations → Identity providers. Existing organisations keep their current methods (https://developers.cloudflare.com/changelog/post/2026-06-18-cloudflare-idp-default/ ; https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/cloudflare/ ; https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/).
- **GitHub** requires creating a GitHub OAuth app (client ID and secret, callback `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback`). No GitHub organisation is needed (https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/github/).
- **Google** requires a Google OAuth client. **[UNVERIFIED]** Setup page not retrieved in search.
- Recommendation: use **One-time PIN** (no third-party setup) and/or the **Cloudflare IdP** restricted to account members. Add GitHub later if Alan prefers it. In every case the Access *policy* is `Allow` → `Include: Emails = <Alan's email>`.

**Validating `Cf-Access-Jwt-Assertion` in the Worker**

Source: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/ ; claims: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/

- Read the **header**, not the `CF_Authorization` cookie.
- Certs (JWKS): `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`.
- `iss` must equal `https://<team>.cloudflareaccess.com` (the team domain).
- `aud` (an array) must contain the application's AUD tag.
- Check `exp` and `nbf`.
- Library: **`jose`** (`createRemoteJWKSet` + `jwtVerify`), as in Cloudflare's Worker example.
- Also check `email` against the allowlisted address, so authorization stays server-side (spec §19).
- Pin the team domain in config. Never derive it from the token (https://developers.cloudflare.com/reference-architecture/design-guides/identity-gated-edge/).
- **Important:** `ctx.access` (pre-parsed identity) is **not passed to Workers that have static assets** (https://developers.cloudflare.com/workers/static-assets/routing/worker-script/ ; https://developers.cloudflare.com/workers/configuration/cloudflare-access/). The studio has static assets, so it **must** verify the JWT itself.

```ts
import { createRemoteJWKSet, jwtVerify } from "jose";
const JWKS = createRemoteJWKSet(new URL(`${env.TEAM_DOMAIN}/cdn-cgi/access/certs`));
const token = request.headers.get("Cf-Access-Jwt-Assertion");
if (!token) return new Response("Forbidden", { status: 403 });
const { payload } = await jwtVerify(token, JWKS, { issuer: env.TEAM_DOMAIN, audience: env.POLICY_AUD });
if (payload.email !== env.ALLOWED_EMAIL) return new Response("Forbidden", { status: 403 });
```

**Disabling `workers.dev` and preview URLs**
- In the Wrangler file set `"workers_dev": false` and `"preview_urls": false`. Set both explicitly.
  - Disabling `workers.dev` does not disable Version/Preview URLs.
  - If `preview_urls` is omitted, Wrangler leaves the existing setting unchanged.
  - Disabling only in the dashboard is undone by the next `wrangler deploy` if the file says otherwise.
- Source: https://developers.cloudflare.com/workers/configuration/routing/workers-dev/ ; https://developers.cloudflare.com/workers/configuration/previews/ ; https://developers.cloudflare.com/changelog/post/2025-10-23-preview-url-default-behavior/
- Do **not** connect the studio Worker to Workers Builds *preview* builds for non-production branches, or turn that off.
  - Preview builds create Preview URLs.
  - **[UNVERIFIED]** The exact Workers Builds setting name for non-production branch builds (https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/).

### 2.4 D1

Sources: https://developers.cloudflare.com/d1/platform/limits/ ; https://developers.cloudflare.com/d1/platform/pricing/ ; https://developers.cloudflare.com/changelog/post/2026-09-01-d1-free-tier-limit-enforcement/

| Item | Free |
|---|---|
| Rows read | 5 million / day |
| Rows written | 100,000 / day |
| Storage | 5 GB total per account |
| Max database size | 500 MB |
| Databases | 10 per account |
| Reset | 00:00 UTC |
| Over the limit | Since 2026-09-01, queries **fail** until reset. Stored data is unaffected. No charge. |

- **Time Travel:** always on, free. Restore to any minute in the last **7 days (Free)** / 30 days (Paid) (https://developers.cloudflare.com/d1/reference/time-travel/).
- **Export:** `npx wrangler d1 export <db> --remote --output=./db.sql`. Options: `--table`, `--no-data`, `--no-schema`.
  - Restore with `wrangler d1 execute <db> --remote --file=./db.sql` (https://developers.cloudflare.com/d1/best-practices/import-export-data/).
  - FTS5/virtual tables need `--compatibility sqlite3_cli_only`, and that dump cannot be re-imported into D1 (https://developers.cloudflare.com/changelog/post/2026-11-12-d1-export-virtual-tables/). **If the studio uses FTS5 for search, design backups to rebuild the index from base tables.**
  - A REST export endpoint also exists (https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/export/).
- Autosave design note: 100,000 rows written/day is ample for one author. Don't write a new revision row on every keystroke; debounce, and coalesce autosaves into the working draft.

### 2.5 R2

Source: https://developers.cloudflare.com/r2/pricing/

| Item | Free each month (Standard storage only) | Beyond the free tier |
|---|---|---|
| Storage | 10 GB-month | $0.015/GB-month |
| Class A ops (writes, lists) | 1 million | $4.50/million |
| Class B ops (reads) | 10 million | $0.36/million |
| Egress | Free, for all storage classes | — |

> **BILLING FLAG: enabling R2 requires buying an R2 subscription with a payment method on file,
> even to use only the free tier.**
> - "Before you create your first bucket, you must purchase R2 from the Cloudflare dashboard"
>   (https://developers.cloudflare.com/r2/get-started/).
> - "A primary payment method is required to purchase Cloudflare products"
>   (https://developers.cloudflare.com/billing/get-started/create-billing-profile/).
> - R2 is usage-billed, so the free tier is **not a hard cap**: going over it costs money.
> - **Alan must approve this step.** Don't use Infrequent Access storage: the free tier doesn't cover it.

The studio is single-user, keeps public images in the GitHub repo (decision 4), and resizes client-side, so usage should stay well under 1 GB.

**Local development** (decision 5) uses Miniflare's local R2 and needs no account.

### 2.6 Workers Free plan (compute)

Source: https://developers.cloudflare.com/workers/platform/limits/ ; https://developers.cloudflare.com/workers/platform/pricing/

| Item | Free |
|---|---|
| Requests | 100,000/day |
| CPU time | **10 ms per invocation** (network wait time doesn't count) |
| Subrequests | **50 external** + 1,000 to Cloudflare services per invocation; 6 simultaneous connections |
| Memory | 128 MB |
| Workers per account | 100 |
| Worker size | 64 MiB uncompressed, all plans, as of Sep 2026 (https://developers.cloudflare.com/changelog/post/2026-09-04-increased-worker-size-limit/) |
| Cron Triggers | 5 per account; 10 ms CPU per run |
| Paid plan | Workers Paid, $5/month minimum. Not needed. |

- Over the request limit on Free you get errors (1027/429), not charges.
- The 2026 subrequest change ("no longer limited to 1000") applies to paid usage. Free remains 50 external (https://developers.cloudflare.com/changelog/post/2026-02-11-subrequests-limit/).

What this means for the studio:
- **Markdown rendering:** do it in the browser (the shared renderer runs in the SPA). Don't render server-side in the Worker; 10 ms CPU is tight for large documents.
- **GitHub API publish:** a commit through the Git Data API takes about one blob per file, plus tree, commit and ref update. That is roughly files + 4 subrequests, within the 50 limit for normal posts.
  - Cap images per publish, or batch blobs, to stay under 50.
  - GitHub wait time doesn't count toward CPU.
- **Image processing:** don't do it in the Worker; 10 ms CPU and 128 MB are not enough for decode, resize and encode.
- **Cloudflare Images:**
  - Free tier is 5,000 unique transformations/month. Over that, new transformations error (9422) and you are not charged (https://developers.cloudflare.com/images/pricing/).
  - Paid is $0.50 per 1,000 unique transformations.
  - The Images binding is billed per unique transformation (https://developers.cloudflare.com/changelog/post/2026-07-01-binding-unique-transformations/).
  - **[UNVERIFIED]** Whether the Images free tier requires enabling a paid Images subscription or a card.
- **Recommendation: resize client-side.** In the browser, draw to a canvas or `OffscreenCanvas` and export WebP/JPEG at 2–3 widths. Re-encoding drops EXIF, which satisfies decision 4's "EXIF-stripped derivatives". Upload the original and the derivatives to R2. This avoids Images entirely and keeps the Worker under 10 ms.
  - Caveat: handle HEIC from iPhone. Safari decodes HEIC to canvas; test on device (spec §22).

### 2.7 Backups (spec §21: independent of provider recovery)

**Recommended: a scheduled GitHub Action in a separate private repo** (for example `aljones1816/studio-backups`). It is free within the GitHub Free plan's included Actions usage for private repos: $12/month, about 2,000 Linux minutes (https://docs.github.com/en/billing/reference/product-usage-included ; https://docs.github.com/en/actions/concepts/billing-and-usage). A daily 2–3 minute job uses about 90 min/month.

Nightly job:
1. `npx wrangler d1 export alanjones-studio --remote --output=backup/db.sql`
   - Cloudflare API token with D1 permissions stored as a secret in the *private* repo only.
   - **[UNVERIFIED]** Minimum D1 permission (Read vs Edit) for `d1 export`. Test with Read first.
2. `rclone copy r2:alanjones-studio-media backup/media` (or `rclone sync`).
   - Uses an R2 S3 API token with **Object Read only**, scoped to the bucket.
   - Endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` (https://developers.cloudflare.com/r2/get-started/cli/ ; https://developers.cloudflare.com/r2/get-started/s3/).
3. Also produce a Markdown archive (the studio's own "complete export", spec §21), so a backup can be read without D1.
4. Commit to the private repo. Media in Git grows the repo; if that becomes large, push media to a second destination instead, or encrypt and store elsewhere. Optionally encrypt everything with `age` before committing, as defence in depth.

Rules:
- **Never** run this in, or push to, the public site repo (decision 4, spec §21).
- Test a restore into a local D1 (`wrangler d1 execute --local --file`) quarterly.

Alternatives considered:
- **Cron Trigger Worker:** free, but 5 triggers and 10 ms CPU per run on Free.
  - Cloudflare's documented D1 backup path is a Workflow that exports to **R2** (https://developers.cloudflare.com/workflows/examples/backup-d1/). That keeps the backup inside Cloudflare, so it is not independent. Fine as a supplementary snapshot, not the primary backup.
- **D1 Time Travel:** 7 days on Free. Use it for quick undo, not as the backup.

### 2.8 Cost summary

| Item | Plan | Expected monthly cost | Card on file? |
|---|---|---|---|
| alanjones.dev zone (DNS, TLS) | Free | $0 | No (expected; **[UNVERIFIED]**) |
| Public site (assets-only Worker) | Workers Free | $0 (asset requests free and unlimited) | No |
| Workers Builds | Free (3,000 min/month) | $0 | No |
| Studio Worker | Workers Free | $0 | No |
| D1 | Free (hard daily caps) | $0 | No |
| **R2** | Usage-billed with free tier | **$0 expected** (well under 10 GB) | **YES: required to enable** |
| **Zero Trust / Access** | Free, ≤50 users | **$0** | **YES: required even on Free** |
| Backups (GitHub Actions, private repo) | GitHub Free | $0 within the included $12/month | No (GitHub) |
| **Total** | | **$0/month** | |

Avoid:
- Upgrading to Workers Paid ($5/month minimum)
- R2 Infrequent Access (no free tier)
- Cloudflare Images paid tier
- Zero Trust pay-as-you-go
- Adding more Access users
- Partial (CNAME) DNS setup (Business plan)
- `run_worker_first: true` on the public site (makes asset requests count and 429 when over the limit)
- Leaving R2 public buckets or the `r2.dev` URL enabled for private media

**[UNVERIFIED]** Whether Cloudflare offers spend alerts or a budget cap for R2 overage. Check Billing in the dashboard after enabling R2.

---

## 3. Provisioning checklist for Alan (in order)

> **Superseded for Phases 3–4 by `studio/docs/DEPLOY.md`** (Phase F): exact commands, resource
> names (`alanjones-studio`, `alanjones-studio-media`, `alanjones-site`), the auth configuration
> (`TEAM_DOMAIN`, `POLICY_AUD`, `ALLOWED_EMAIL`), bypass tests and rollback. The JWT check is
> hand-written with WebCrypto rather than `jose` (decision 8).

Legend:
- **[APPROVAL]** Alan decides or acts; an agent must not do it.
- **[BILLING]** Requires a payment method on file.
- **[DNS]** Touches live DNS.

Phases 1–2 can happen any time before launch and do not move the site. Phase 6 is the launch cutover (decision 1).

### Phase 0: Before starting
1. Re-check the pricing and limits pages linked in §2.1–§2.6 in a browser. Note anything that changed. **[APPROVAL]**
2. Log in to the current DNS host. **Export or screenshot every DNS record** for alanjones.dev: A, AAAA, CNAME (`www`), MX, all TXT (SPF, DKIM selectors, DMARC, GitHub Pages verification), CAA, SRV. **[APPROVAL]**
3. At the registrar, check whether **DNSSEC** is on. If it is, **remove the DS record** and wait at least 24 h before step 7. **[APPROVAL] [DNS]**
4. Optional: lower TTLs on the current records to 300 s a day ahead. **[DNS]**

### Phase 1: Move DNS to Cloudflare (no site change)
5. Cloudflare dashboard → **Domains → Onboard a domain** → `alanjones.dev` → **Free** plan → import records (quick scan). **[APPROVAL]**
6. Compare Cloudflare's imported records with the export from step 2. Add anything missing, especially DKIM. Set **all records to DNS only (grey cloud)** for now, including the four GitHub Pages A records and `www` CNAME. Make sure MX and mail records are grey. **[APPROVAL] [DNS]**
7. At the registrar, replace the nameservers with the two Cloudflare shows, copied exactly. **[APPROVAL] [DNS]**
8. Wait for the "Active" email from Cloudflare (minutes to 24 h). Verify:
   - `dig NS alanjones.dev @1.1.1.1`
   - `dig alanjones.dev MX +short`
   - the site still loads from GitHub Pages
   - send and receive a test email
9. Re-enable **DNSSEC** in Cloudflare (DNS → Settings), then add the DS record it gives you at the registrar. **[APPROVAL] [DNS]**

### Phase 2: Billing-gated services (do only once Alan approves)
10. **Zero Trust:** dashboard → Zero Trust → choose a team name (becomes `<team>.cloudflareaccess.com`) → select the **Free** plan → **enter payment details (not charged)**. **[APPROVAL] [BILLING]**
11. Zero Trust → Integrations → Identity providers. Confirm or add **One-time PIN**. Optionally keep the **Cloudflare** IdP with "Restrict to account members" on. Optionally add GitHub, which needs a GitHub OAuth app. **[APPROVAL]**
12. **R2:** dashboard → Storage & databases → R2 → Overview → **purchase R2** (usage-billed, free tier included). **[APPROVAL] [BILLING]**
13. Optional: check Billing for usage notifications or alerts and set one at $1. **[APPROVAL]** (availability **[UNVERIFIED]**)

### Phase 3: Create the studio's data resources (agents can prepare the commands; Alan runs them or approves)
14. `npx wrangler login` (Alan's browser). **[APPROVAL]**
15. `npx wrangler d1 create alanjones-studio`. Copy the `database_id` into `studio/worker/wrangler.jsonc`. **[APPROVAL]**
16. `npx wrangler r2 bucket create alanjones-studio-media`. Keep the bucket **private**: no public access, no `r2.dev`. **[APPROVAL]**
17. Apply migrations: `npx wrangler d1 migrations apply alanjones-studio --remote`. **[APPROVAL]**

### Phase 4: Deploy the studio behind Access (before any real content goes in)
18. Confirm `studio/wrangler.jsonc` has:
    - `workers_dev: false`
    - `preview_urls: false`
    - `assets` with `not_found_handling: "single-page-application"` and `run_worker_first: ["/api/*"]`
    - D1 and R2 bindings
    - vars `TEAM_DOMAIN`, `POLICY_AUD`, `ALLOWED_EMAIL`
19. Deploy the studio Worker: first deploy via `npx wrangler deploy`, or connect Workers Builds with root directory `studio/` and production-branch builds only. **[APPROVAL]**
20. Worker → Settings → Domains & Routes → **add Custom Domain `studio.alanjones.dev`**. Cloudflare creates the DNS record and certificate. **[DNS] [APPROVAL]**
21. **Enable Cloudflare Access on the Worker** (Worker-level). Also create a **self-hosted Access application** for `studio.alanjones.dev`.
    - Policy: **Allow → Include → Emails → Alan's address**; nothing else.
    - Session duration: e.g. 24 h–1 week.
    - Copy the **AUD tag** into `POLICY_AUD` and redeploy. **[APPROVAL]**
22. Bypass tests (agent-run, from a logged-out browser or curl):
    - `https://studio.alanjones.dev/` and `/api/...` redirect to Access or return 403.
    - `https://<worker>.<subdomain>.workers.dev` does not resolve or serve.
    - A forged or missing `Cf-Access-Jwt-Assertion` returns 403 from the API.
    - Log in as Alan works; log in as another email is denied.

### Phase 5: Backups
23. Create a **private** GitHub repo, e.g. `studio-backups`. **[APPROVAL]**
24. Create tokens and store them only as secrets in that private repo: **[APPROVAL]**
    - a Cloudflare API token with D1 access (narrowest that works)
    - an R2 API token with **Object Read** on `alanjones-studio-media` only
25. Add the nightly backup workflow (§2.7). Run it once. Do a test restore to local D1. **[APPROVAL]**

### Phase 6: Launch cutover of the public site (with the studio, per decision 1)
26. Create the public-site Worker: Workers & Pages → Create → import the GitHub repo.
    - Root directory: repo root, or the site directory.
    - Build command: `npm run build`.
    - Deploy: `npx wrangler deploy` with `assets.directory: "./dist"` and `not_found_handling: "404-page"`.
    - Production branch: `main`.
    - Installing the Cloudflare GitHub App on the repo is part of this. **[APPROVAL]**
27. Verify the full site on its `workers.dev` URL: all ~15 pages, 404 page, feeds and assets.
28. At a quiet time, in Cloudflare DNS: **[APPROVAL] [DNS]**
    1. delete the four GitHub Pages A records (and any AAAA) on the apex, and the `www` CNAME;
    2. immediately add Workers **Custom Domains** `alanjones.dev` and `www.alanjones.dev` to the public-site Worker. Optionally add a redirect rule from `www` to the apex.
    - Check HTTPS on both within a few minutes.
29. Set `workers_dev: false` on the public-site Worker, so there is one canonical URL. Redeploy.
30. GitHub repo → Settings → Pages: remove the custom domain and unpublish/disable GitHub Pages. Keep the GitHub domain-verification TXT record. **[APPROVAL]**
31. Rollback, if needed: remove the Custom Domains and re-add the four GitHub A records and `www` CNAME (GitHub Pages must still be enabled for this to work, so do step 30 only after a day of stable traffic).

---

## 4. Unverified points (consolidated)

1. All Cloudflare facts came from search results quoting official pages. Direct fetch of `developers.cloudflare.com` was blocked in this session. Spot-check the limits and pricing pages in a browser.
2. Free *zone* onboarding needs no payment method (expected, per "no credit card required" on https://www.cloudflare.com/plans/).
3. Whether static-asset-only requests count toward the 100,000/day Worker request limit (believed not to matter for an assets-only Worker).
4. GitHub Pages behind proxied (orange-cloud) records may fail certificate renewal (general knowledge). The plan keeps them grey.
5. How long the certificate takes to issue on Workers Custom Domain cutover (expected seconds to minutes).
6. Google IdP setup steps for Access (page not retrieved).
7. Community report that Zero Trust Free checkout authorises charges beyond 50 seats. Not official, and moot with a one-email policy.
8. Whether Cloudflare Images free tier requires a subscription or card (irrelevant if images are resized client-side).
9. Minimum API token permission for `wrangler d1 export`.
10. Exact Workers Builds setting for disabling non-production (preview) branch builds.
11. Whether spend alerts or a budget cap exist for R2 overage.

## 5. Citations

Cloudflare (official):
- Workers limits: https://developers.cloudflare.com/workers/platform/limits/
- Workers pricing: https://developers.cloudflare.com/workers/platform/pricing/
- Static assets billing and limitations: https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/
- Static asset limit increase (paid only): https://developers.cloudflare.com/changelog/post/2025-09-02-increased-static-asset-limits/
- Worker size 64 MiB: https://developers.cloudflare.com/changelog/post/2026-09-04-increased-worker-size-limit/
- Subrequests change: https://developers.cloudflare.com/changelog/post/2026-02-11-subrequests-limit/
- Pages overview (start with Workers): https://developers.cloudflare.com/pages/
- Workers best practices: https://developers.cloudflare.com/workers/best-practices/workers-best-practices/
- C3 defaults: https://developers.cloudflare.com/pages/get-started/c3/
- Migrate from Pages: https://developers.cloudflare.com/workers/static-assets/migration-guides/migrate-from-pages/
- Pages limits: https://developers.cloudflare.com/pages/platform/limits/
- Pages custom domains: https://developers.cloudflare.com/pages/configuration/custom-domains/
- Astro on Workers: https://developers.cloudflare.com/workers/framework-guides/web-apps/astro/
- SPA routing: https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/
- Static assets binding / `run_worker_first`: https://developers.cloudflare.com/workers/static-assets/binding/
- Worker script + `ctx.access` limitation: https://developers.cloudflare.com/workers/static-assets/routing/worker-script/
- Workers Builds: https://developers.cloudflare.com/workers/ci-cd/builds/ , https://developers.cloudflare.com/workers/ci-cd/builds/configuration/ , https://developers.cloudflare.com/workers/ci-cd/builds/advanced-setups/ , https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/ , https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/
- GitHub Actions: https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/
- Workers permissions: https://developers.cloudflare.com/workers/authorization/workers/
- Custom domains: https://developers.cloudflare.com/workers/configuration/routing/custom-domains/
- Routes: https://developers.cloudflare.com/workers/configuration/routing/routes/
- workers.dev: https://developers.cloudflare.com/workers/configuration/routing/workers-dev/
- Version/preview URLs: https://developers.cloudflare.com/workers/configuration/previews/
- Preview URL default change: https://developers.cloudflare.com/changelog/post/2025-10-23-preview-url-default-behavior/
- Partial setup: https://developers.cloudflare.com/dns/zone-setups/partial-setup/
- Full setup: https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/
- Onboard a domain: https://developers.cloudflare.com/fundamentals/manage-domains/add-site/
- DNS quick scan: https://developers.cloudflare.com/dns/zone-setups/reference/dns-quick-scan/
- DNSSEC timing: https://developers.cloudflare.com/registrar/get-started/transfer-domain-to-cloudflare/ , https://developers.cloudflare.com/learning-paths/dns-best-practices/concepts/phase-1/
- Zero Trust getting-started FAQ (payment on Free): https://developers.cloudflare.com/cloudflare-one/faq/getting-started-faq/
- Zero Trust setup: https://developers.cloudflare.com/cloudflare-one/setup/
- Zero Trust pricing: https://www.cloudflare.com/plans/sase-zero-trust/ ; Access product: https://www.cloudflare.com/sase/products/access/
- Self-hosted public app: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/
- One-click Access for Workers: https://developers.cloudflare.com/changelog/post/2025-10-03-one-click-access-for-workers/
- Worker-level Access: https://developers.cloudflare.com/changelog/post/2026-08-14-workers-access/ ; https://developers.cloudflare.com/workers/configuration/cloudflare-access/
- Validate JWTs: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
- Application token claims: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/
- Identity-gated edge guidance: https://developers.cloudflare.com/reference-architecture/design-guides/identity-gated-edge/
- Cloudflare IdP default: https://developers.cloudflare.com/changelog/post/2026-06-18-cloudflare-idp-default/ ; https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/cloudflare/
- One-time PIN: https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/
- GitHub IdP: https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/github/
- D1 limits / pricing: https://developers.cloudflare.com/d1/platform/limits/ , https://developers.cloudflare.com/d1/platform/pricing/
- D1 free-tier enforcement: https://developers.cloudflare.com/changelog/post/2026-09-01-d1-free-tier-limit-enforcement/
- D1 Time Travel: https://developers.cloudflare.com/d1/reference/time-travel/
- D1 import/export: https://developers.cloudflare.com/d1/best-practices/import-export-data/
- D1 export virtual tables: https://developers.cloudflare.com/changelog/post/2026-11-12-d1-export-virtual-tables/
- D1 export API: https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/export/
- Workflows D1 backup: https://developers.cloudflare.com/workflows/examples/backup-d1/
- R2 pricing: https://developers.cloudflare.com/r2/pricing/
- R2 get started (purchase required): https://developers.cloudflare.com/r2/get-started/
- Billing profile (payment method required): https://developers.cloudflare.com/billing/get-started/create-billing-profile/
- R2 CLI/rclone, S3: https://developers.cloudflare.com/r2/get-started/cli/ , https://developers.cloudflare.com/r2/get-started/s3/
- Images pricing: https://developers.cloudflare.com/images/pricing/ ; binding billing: https://developers.cloudflare.com/changelog/post/2026-07-01-binding-unique-transformations/
- Cloudflare plans: https://www.cloudflare.com/plans/

GitHub (official):
- Pages custom domain management: https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site
- Pages domain verification: https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/verifying-your-custom-domain-for-github-pages
- Actions included usage: https://docs.github.com/en/billing/reference/product-usage-included ; https://docs.github.com/en/actions/concepts/billing-and-usage
