#!/usr/bin/env node
/**
 * Scan built client output for things that must never ship to a browser:
 *
 *   node studio/scripts/scan-dist.mjs            (runs after `npm run build` in studio/)
 *   SCAN_FORBID="a@b.example,other" node studio/scripts/scan-dist.mjs
 *
 * Scans studio/app/dist (the studio bundle) and, when present, dist/ (the public site build) for:
 *   - token formats: GitHub (ghp_/gho_/ghu_/ghs_/ghr_/github_pat_), private keys, JWTs, AWS keys;
 *   - the dev-bypass machinery (the STUDIO_DEV_TOKEN name, the X-Studio-Dev-Token header name, and
 *     the actual token value from studio/worker/.dev.vars if that file exists);
 *   - email addresses, except ones the public site's source (src/) already publishes;
 *   - every string in SCAN_FORBID (comma-separated): pass the private Access email and any secret
 *     you want to be sure is absent. With SCAN_FORBID the repository's tracked files are scanned too.
 *
 * Exits 1 and prints file and match (secrets redacted) on any finding.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const STUDIO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(STUDIO, "..");
const TARGETS = [path.join(STUDIO, "app/dist"), path.join(REPO, "dist")].filter((d) => fs.existsSync(d));

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const SECRETS = [
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ["AWS key", /\bAKIA[0-9A-Z]{16}\b/g],
  ["dev token name", /STUDIO_DEV_TOKEN|STUDIO_DEV_AUTH_BYPASS/g],
  ["dev token header", /x-studio-dev-token/gi],
];

const forbid = (process.env.SCAN_FORBID ?? "").split(",").map((s) => s.trim()).filter(Boolean);
try {
  const devVars = fs.readFileSync(path.join(STUDIO, "worker/.dev.vars"), "utf8");
  const tok = /^\s*STUDIO_DEV_TOKEN\s*=\s*"?([^"\s]+)"?\s*$/m.exec(devVars)?.[1];
  if (tok && tok.length >= 12) forbid.push(tok);
} catch {
  /* no local .dev.vars */
}

/** Emails the public site already publishes (its own source): not a leak if they appear in a bundle. */
function publicEmails() {
  const out = new Set();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(astro|ts|js|mjs|md|mdx|json|yaml|yml)$/.test(e.name)) for (const m of fs.readFileSync(p, "utf8").matchAll(EMAIL)) out.add(m[0].toLowerCase());
    }
  };
  walk(path.join(REPO, "src"));
  return out;
}

const allowedEmails = publicEmails();
const findings = [];
const redact = (s) => (s.length <= 8 ? "****" : `${s.slice(0, 4)}…${s.slice(-2)} (${s.length} chars)`);

function scanText(file, text) {
  for (const [kind, re] of SECRETS) for (const m of text.matchAll(re)) findings.push(`${file}: ${kind}: ${redact(m[0])}`);
  for (const m of text.matchAll(EMAIL)) if (!allowedEmails.has(m[0].toLowerCase())) findings.push(`${file}: email not published by the site: ${m[0]}`);
  const lower = text.toLowerCase();
  for (const f of forbid) if (lower.includes(f.toLowerCase())) findings.push(`${file}: forbidden string: ${redact(f)}`);
}

let files = 0;
const walkDist = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walkDist(p);
    else if (/\.(html|js|mjs|css|json|txt|xml|svg|map|webmanifest)$|^_headers$|^_redirects$/.test(e.name)) {
      files++;
      scanText(path.relative(REPO, p), fs.readFileSync(p, "utf8"));
    }
  }
};
for (const t of TARGETS) walkDist(t);

// With explicit forbidden strings, also make sure none is committed anywhere in the repository.
if (forbid.length && process.env.SCAN_FORBID) {
  for (const f of forbid) {
    try {
      const hits = execFileSync("git", ["grep", "-l", "-i", "-F", "-e", f], { cwd: REPO, encoding: "utf8" }).trim();
      if (hits) for (const h of hits.split("\n")) findings.push(`${h} (tracked file): forbidden string: ${redact(f)}`);
    } catch {
      /* git grep exits 1 when nothing matches */
    }
  }
}

if (!TARGETS.length) {
  console.error("scan-dist: nothing to scan (build first).");
  process.exit(1);
}
if (findings.length) {
  console.error(`scan-dist: ${findings.length} finding(s) in ${files} files:\n  ${findings.join("\n  ")}`);
  process.exit(1);
}
console.log(`scan-dist: ${files} files in ${TARGETS.map((t) => path.relative(REPO, t) || ".").join(", ")}: no secrets, dev-bypass traces or unpublished emails.`);
