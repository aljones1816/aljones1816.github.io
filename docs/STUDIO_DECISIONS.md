# Survey Studio — decisions log

Decisions taken by Alan and the coordinating agent on top of `docs/STUDIO_SPEC.md`.
Newest last. Each entry says who decided and why.

## 2026-12-14 — with Alan

1. **Launch together.** The redesigned public site stays on branch
   `claude/vigilant-lamport-f820gz` until the studio is ready; both launch together.
2. **All hosting moves to Cloudflare.** Public Astro site as static assets on Cloudflare;
   studio on its own protected subdomain (e.g. `studio.alanjones.dev`) behind Cloudflare Access.
3. **Alan has a Cloudflare account; alanjones.dev DNS is currently elsewhere.** Whether DNS
   must move to Cloudflare (for Access / Workers custom domains) is to be verified against current
   Cloudflare documentation before anything is provisioned. Nothing paid is enabled without
   Alan's explicit approval.
4. **Publishing = commit to GitHub.** Publishing writes the published Markdown (and published,
   EXIF-stripped image derivatives) into this repository as a single commit, which triggers a
   static rebuild of the public site. The public site never depends on the studio being up.
   Drafts, private notes, scratchpad entries, revision history and draft media live only in the
   studio's private storage (D1 / R2) and are never written to the repository, which is public.

## 2026-12-14 — coordinator

5. **Develop locally first.** The studio is built and tested against Cloudflare's local
   emulation (wrangler / workerd / miniflare: local D1 and R2) with no account access. Deployment
   is a separate, approved step.
6. **Monorepo.** Studio source lives in this repository (`studio/`), sharing design tokens and the
   content renderer with the public site. Source code is public; content data is not.
7. **Canonical format: Markdown-first** (spec §6.4 preference), with a documented directive
   syntax for structured blocks, unless Phase A shows it cannot represent the block set faithfully.
   One shared renderer turns that Markdown into the HTML used by both the public site and the
   studio preview, so preview fidelity is structural rather than approximate.

## 8. Minimize third-party dependencies (Alan, 2026-12-14)

Prefer building over installing wherever building is reasonable.

A dependency is kept only when building it ourselves would be unreasonable: rich-text engine internals (ProseMirror core), math typesetting, and possibly syntax highlighting. Each kept dependency gets a "why not build it" justification in `studio/docs/EDITOR_DECISION.md`.

This applies to the editor layer, the Markdown renderer, the UI framework choice, and the Worker API.

## 9. Editor foundation and format (Phase A result, 2026-12-14)

**Decisions**
- **Editor:** ProseMirror core packages used directly, with our own Markdown↔ProseMirror converter. Vanilla TypeScript; no React.
- **Source mode:** a textarea with our own highlight overlay. CodeMirror 6 is the documented fallback.
- **Format:** CommonMark + GFM + YAML frontmatter + `$$` math + block-only directives. The full spec is in `studio/docs/FORMAT.md`.
- **Renderer:** our own `@survey-studio/render`, shared by the studio preview and the public site. It will replace Sätteri via `markdown.processor`, with byte-identical output on the current site.
- **Runtime dependencies:** 14 packages, all MIT (ProseMirror core, KaTeX, commander). Shiki is reused through Astro.

**Rejected:** Tiptap (46 packages) and Milkdown (173). Both altered content on open-and-save.

**Gate before relying on mobile:** testing on a real iOS and Android device.

The reasons are in `studio/docs/EDITOR_DECISION.md`.

## 10. DNS moved to Cloudflare (2026-12-14)

alanjones.dev nameservers now point to Cloudflare (Free plan). The 18 records were copied from Porkbun, all DNS only:
- **Website:** the apex A records for GitHub Pages and `www`.
- **SetLift:** `fit`.
- **Email:** Proton MX/SPF/DKIM/DMARC/verification, plus SMTP2GO DKIM/return/link and Porkbun DKIM.

Removed:
- `resume` (the server is gone) and its stale `_acme-challenge` TXT records.
- `blog` (unused; a dangling GitHub Pages CNAME).

The site and email were verified working after the move. The zone is Active. DNSSEC is enabled in Cloudflare, and its DS record (key tag 2371, algorithm 13, digest type 2) was added at Porkbun on 2026-12-14. The site stays on GitHub Pages until launch.

## 11. Cloudflare account readiness (2026-12-14)

**Deploy token.** Its value is stored only as a session network secret, never in the repo. It has:
- account-level Workers Scripts, D1, R2, and Access: Apps and Policies, all Edit;
- Account Settings Read and User Details Read;
- zone-level DNS Edit and Workers Routes Edit, restricted to alanjones.dev.

It was verified that the token has no DNS or route access on other zones.

**Account state.**
- R2 is enabled and has no buckets yet.
- Zero Trust already exists, because the account also hosts other projects.

**Rule.** Agents create and modify only resources named `alanjones-…` and never touch other projects' Workers, D1 databases or Access apps.

## 12. Studio sign-in (Alan, 2026-12-14)

- **Identity provider:** Cloudflare Access One-time PIN, a code emailed to Alan's address. Add it under Zero Trust → Integrations → Identity providers if it isn't already enabled.
- **Session duration:** 1 week. Set it on both the self-hosted app for `studio.alanjones.dev` and the Worker-level Access policy.
- **Policy:** allow exactly one email. The email is never committed; it is entered at deploy time as the Access policy value and the `ALLOWED_EMAIL` secret.

## 13. Studio deployed (2026-12-14)

**Created:**
- D1 `alanjones-studio`, with migrations 0001 and 0002 applied.
- R2 bucket `alanjones-studio-media`: private, r2.dev URL disabled, no domains.
- Worker `alanjones-studio`, deployed by `.github/workflows/studio-deploy.yml` (GitHub Actions, `studio` environment secrets). Deploying from the agent session isn't possible, because the session proxy rewrites the Authorization header that wrangler's asset upload JWT needs, and the dashboard Git connection wasn't available for the existing Worker.
- Worker secrets `TEAM_DOMAIN`, `POLICY_AUD` and `ALLOWED_EMAIL`. Their values live only in Cloudflare.
- Access: a reusable policy `alanjones-studio-allow-alan` (one email, 168 h) and a self-hosted app `alanjones-studio` for `studio.alanjones.dev` (168 h, HttpOnly, binding cookie, SameSite Lax, hidden from the launcher). The identity provider is the account's existing Cloudflare IdP.
- Custom domain `studio.alanjones.dev` on the Worker.

**Not created:** Worker-level Access. `workers_dev` and preview URLs are disabled, so the hostname app is the only way in.

**Logged-out checks run from outside:** the shell and all API paths return a 302 to the Access login, including with a forged JWT, a forged cookie, spoofed identity headers, POST, and the `//api` and `%61pi` path variants. The team JWKS serves 2 keys.

## 14. Launch (2026-12-15)

- `master` (the default branch) was fast-forwarded to the new site and studio. The studio publishes to `master` (`GITHUB_BRANCH`), and `site-deploy.yml` and `studio-deploy.yml` deploy from `master`.
- **DNS cutover.** The four GitHub Pages A records and the `www` CNAME were removed. `alanjones.dev` and `www.alanjones.dev` are now Workers Custom Domains on `alanjones-site`. (Correction: www serves the same site with a canonical link to the apex; it does not redirect. A Cloudflare Redirect Rule, www → apex, is the fix.) The site served from Cloudflare about 10 s later, with a valid certificate and the CSP headers.
- **Rollback.** Remove the two custom domains, then re-add the A records 185.199.108–111.153 and `www` CNAME `aljones1816.github.io` (DNS only). GitHub Pages was unpublished on 2026-12-15 after a stable launch, so rollback now also means re-publishing it.
- **Studio import.** The 14 published documents were imported into remote D1 next to Alan's existing draft. A safety export was taken first.
- **Cloudflare Web Analytics.** Cloudflare auto-injects its beacon for browsers on alanjones.dev. The site CSP blocks it, so no data is collected; Alan is to disable it in the dashboard.
- **Follow-ups after a stable day:**
  - Set `workers_dev: false` on `alanjones-site`.
  - Disable GitHub Pages and remove the Pages job from `deploy.yml`.
  - Set up the backup workflow (`studio/docs/BACKUP.md`).
  - Make `pages/home.md` publishable from the studio.
  - Test on real iOS and Android devices.
