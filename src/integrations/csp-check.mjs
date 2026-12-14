// @ts-check
/**
 * Build-time check for the site's Content Security Policy (public/_headers, applied by the
 * Cloudflare Worker that serves alanjones.dev; GitHub Pages ignores the file).
 *
 * The policy allows inline scripts only by sha256 hash. Two are needed: the terrain plate's
 * pre-paint script, which must run before first paint so the plate does not jump, and the
 * homepage's legacy hash-route redirect. After every build this integration hashes each inline
 * script in dist/ and fails the build if any hash is missing from `script-src`. It prints the
 * line to paste. Inline event-handler attributes (`onclick=` …) are also refused: the policy
 * blocks them, and so does this check.
 * (REVIEW_SECURITY: "backstops: a CSP for alanjones.dev")
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Inline scripts the browser executes (no src; a JavaScript type or none). */
const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const NON_JS = /\btype\s*=\s*["']?(application\/(ld\+)?json|importmap|text\/plain|speculationrules)/i;

/** @param {string} dir */
function htmlFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...htmlFiles(p));
    else if (e.name.endsWith(".html")) out.push(p);
  }
  return out;
}

/** @param {string} distDir */
export function checkCsp(distDir) {
  const headers = fs.readFileSync(path.join(distDir, "_headers"), "utf8");
  const csp = /^\s*Content-Security-Policy:\s*(.+)$/m.exec(headers)?.[1] ?? "";
  const scriptSrc = /(?:^|;)\s*script-src\s+([^;]+)/.exec(csp)?.[1] ?? "";
  const allowed = new Set(scriptSrc.match(/'sha256-[A-Za-z0-9+/=]+'/g) ?? []);
  /** @type {string[]} */
  const problems = [];
  const used = new Set();
  if (!csp) problems.push("public/_headers has no Content-Security-Policy for /*");
  for (const file of htmlFiles(distDir)) {
    const rel = path.relative(distDir, file);
    const html = fs.readFileSync(file, "utf8");
    for (const m of html.matchAll(SCRIPT_RE)) {
      const [, attrs, body] = m;
      if (/\bsrc\s*=/.test(attrs) || NON_JS.test(attrs)) continue;
      const hash = `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`;
      used.add(hash);
      if (!allowed.has(hash)) problems.push(`${rel}: inline script not allowed by the CSP. Add ${hash} to script-src in public/_headers.`);
    }
    const noScripts = html.replace(SCRIPT_RE, "");
    for (const m of noScripts.matchAll(/<[a-z][^>]*?\s(on[a-z]+)\s*=/gi)) problems.push(`${rel}: inline event handler ${m[1]}= is blocked by the CSP.`);
    if (/\bhref\s*=\s*["']?\s*javascript:/i.test(noScripts)) problems.push(`${rel}: javascript: URL is blocked by the CSP.`);
  }
  const stale = [...allowed].filter((h) => !used.has(h));
  return { problems, stale, hashes: [...used] };
}

/** @returns {import("astro").AstroIntegration} */
export default function cspCheck() {
  return {
    name: "csp-check",
    hooks: {
      "astro:build:done": ({ dir, logger }) => {
        const { problems, stale } = checkCsp(fileURLToPath(dir));
        for (const s of stale) logger.warn(`script-src hash ${s} in public/_headers is no longer used by any page.`);
        if (problems.length) throw new Error(`Content Security Policy check failed:\n  ${problems.join("\n  ")}`);
        logger.info("every inline script is allowed by its sha256 hash; no inline handlers");
      },
    },
  };
}
