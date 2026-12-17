/**
 * Deploy configuration guards. These read the real wrangler files, so a careless edit that would
 * deploy the dev bypass, re-enable workers.dev or preview URLs, or touch a resource outside this
 * project fails the suite.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appHeadersFile, APP_CSP } from "../src/headers.ts";

const WORKER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(WORKER, "../..");

/** JSONC → JSON: drop // and /* *\/ comments and trailing commas, leaving string contents alone. */
export function parseJsonc(text: string): any {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const read = (p: string) => parseJsonc(fs.readFileSync(p, "utf8"));

/** Every key and string value anywhere in a parsed config. */
function walk(v: unknown, keys: string[] = [], strings: string[] = []): { keys: string[]; strings: string[] } {
  if (typeof v === "string") strings.push(v);
  else if (Array.isArray(v)) v.forEach((x) => walk(x, keys, strings));
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      keys.push(k);
      walk(x, keys, strings);
    }
  return { keys, strings };
}

const DEV_ONLY = ["STUDIO_DEV_AUTH_BYPASS", "STUDIO_DEV_TOKEN"];
const NOT_IN_FILE = [...DEV_ONLY, "TEAM_DOMAIN", "POLICY_AUD", "ALLOWED_EMAIL", "GITHUB_TOKEN"];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

describe("studio Worker (studio/worker/wrangler.jsonc)", () => {
  const cfg = read(path.join(WORKER, "wrangler.jsonc"));
  const { keys, strings } = walk(cfg);

  it("has no dev bypass, Access settings or secrets anywhere in the file", () => {
    for (const k of NOT_IN_FILE) expect(keys, k).not.toContain(k);
    for (const s of strings) for (const k of DEV_ONLY) expect(s).not.toContain(k);
    expect(Object.keys(cfg.vars ?? {}).sort()).toEqual(["GITHUB_API_URL", "GITHUB_BRANCH", "GITHUB_REPO", "GITHUB_WORKFLOW", "PUBLIC_SITE_URL"]);
    // No per-environment overrides that could reintroduce any of it.
    expect(cfg.env).toBeUndefined();
    // Dashboard values (TEAM_DOMAIN, POLICY_AUD) survive deploys.
    expect(cfg.keep_vars).toBe(true);
  });

  it("disables workers.dev and preview URLs explicitly, and declares no routes", () => {
    expect(cfg.workers_dev).toBe(false);
    expect(cfg.preview_urls).toBe(false);
    expect(cfg.routes).toBeUndefined();
    expect(cfg.route).toBeUndefined();
  });

  it("names every Cloudflare resource alanjones-… (decision 11)", () => {
    expect(cfg.name).toBe("alanjones-studio");
    // The id is the placeholder until DEPLOY.md step 1 (a real D1 id is not a credential, but it is
    // only filled in at deploy time; see DEPLOY.md on whether to commit it).
    expect(cfg.d1_databases).toEqual([{ binding: "DB", database_name: "alanjones-studio", database_id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/), migrations_dir: "migrations" }]);
    expect(cfg.r2_buckets).toEqual([{ binding: "MEDIA", bucket_name: "alanjones-studio-media" }]);
    // One nightly backup (src/backup.ts), nothing more frequent.
    expect(cfg.triggers).toEqual({ crons: ["17 7 * * *"] });
  });

  it("serves the app build as an SPA and runs the Worker first only for /api", () => {
    expect(cfg.assets).toEqual({ directory: "../app/dist", binding: "ASSETS", not_found_handling: "single-page-application", run_worker_first: ["/api/*"] });
    expect(cfg.main).toBe("src/index.ts");
  });

  it("contains no email address, real id or token", () => {
    const raw = fs.readFileSync(path.join(WORKER, "wrangler.jsonc"), "utf8");
    expect(raw).not.toMatch(EMAIL);
    expect(raw).not.toMatch(/account_id/);
    expect(raw).not.toMatch(/gh[pousr]_[A-Za-z0-9]{20,}|github_pat_/);
  });

  it("keeps .dev.vars out of git", () => {
    const tracked = execFileSync("git", ["ls-files", "--", "studio/worker"], { cwd: REPO, encoding: "utf8" }).split("\n");
    expect(tracked).not.toContain("studio/worker/.dev.vars");
    expect(tracked.filter((f) => /\.dev\.vars/.test(f))).toEqual(["studio/worker/.dev.vars.example"]);
  });
});

describe("public site Worker (wrangler.jsonc at the repository root)", () => {
  const cfg = read(path.join(REPO, "wrangler.jsonc"));

  it("is an assets-only Worker serving dist/ with the 404 page", () => {
    expect(cfg.name).toBe("alanjones-site");
    expect(cfg.main).toBeUndefined();
    expect(cfg.assets).toEqual({ directory: "./dist", not_found_handling: "404-page" });
    expect(cfg.preview_urls).toBe(false);
    expect(typeof cfg.workers_dev).toBe("boolean");
    expect(cfg.routes).toBeUndefined();
    expect(cfg.vars).toBeUndefined();
    expect(cfg.d1_databases ?? cfg.r2_buckets).toBeUndefined();
  });
});

describe("app headers file", () => {
  it("is generated from src/headers.ts and, when the app is built, matches dist/_headers", () => {
    const text = appHeadersFile();
    expect(text).toContain(`Content-Security-Policy: ${APP_CSP}`);
    expect(text.split("\n")[1]).toBe("/*");
    const built = path.join(WORKER, "../app/dist/_headers");
    if (fs.existsSync(built)) expect(fs.readFileSync(built, "utf8")).toBe(text);
  });
});
