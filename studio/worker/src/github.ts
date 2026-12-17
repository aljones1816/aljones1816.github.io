/**
 * The two GitHub REST endpoints the studio needs, over fetch (no SDK): start the public site's
 * deploy workflow (workflow_dispatch) after a publish, and read that workflow's runs for the
 * rebuild status. The site build then reads published content from D1 and R2 itself
 * (scripts/content.mjs at the repository root): the studio never writes to the repository.
 *
 * The token comes from the Worker secret GITHUB_TOKEN (fine-grained, this repository only,
 * Actions: read and write) and is only ever sent to GITHUB_API_URL; it is never returned to a
 * client or logged.
 */
import { HttpError } from "./http.ts";

export interface GitHubEnv {
  GITHUB_TOKEN?: string;
  /** "owner/name" */
  GITHUB_REPO?: string;
  /** The branch the deploy workflow runs on (default master). */
  GITHUB_BRANCH?: string;
  /** The site's deploy workflow file (default site-deploy.yml). */
  GITHUB_WORKFLOW?: string;
  /** Default https://api.github.com. Tests point it at the local fake (test/fake-github.ts). */
  GITHUB_API_URL?: string;
}

export class GitHubError extends Error {
  constructor(
    public status: number,
    message: string,
    public body?: unknown,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

/**
 * Where the token may be sent: GitHub's API, or a loopback fake in tests. Anything else (a typo, a
 * hostile var) leaves publishing unconfigured rather than sending the token somewhere else.
 */
export function apiBase(env: GitHubEnv): string | null {
  const base = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  if (base === "https://api.github.com") return base;
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(base) ? base : null;
}

export function configured(env: GitHubEnv): boolean {
  return !!env.GITHUB_TOKEN && !!env.GITHUB_REPO && /^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPO) && apiBase(env) !== null;
}

export class GitHub {
  readonly repo: string;
  readonly branch: string;
  readonly workflow: string;
  private base: string;
  /** Requests made by this client (subrequest accounting, asserted in tests). */
  calls = 0;

  constructor(
    private env: GitHubEnv,
    private f: typeof fetch = (...a) => fetch(...a),
  ) {
    if (!configured(env)) throw new HttpError(503, "rebuild_not_configured", "Site rebuilds are not set up: the studio has no GitHub token. See studio/docs/PUBLISHING.md.");
    this.repo = env.GITHUB_REPO!;
    this.branch = env.GITHUB_BRANCH || "master";
    this.workflow = env.GITHUB_WORKFLOW || "site-deploy.yml";
    this.base = apiBase(env)!;
  }

  async request<T>(method: string, path: string, body?: unknown, accept = "application/vnd.github+json"): Promise<T> {
    this.calls++;
    let res: Response;
    try {
      res = await this.f(`${this.base}/repos/${this.repo}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.env.GITHUB_TOKEN}`,
          Accept: accept,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "survey-studio",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        // Never follow a redirect with the token attached (a renamed repository answers 301).
        // "manual", not "error": workerd accepts "error" only behind a compatibility flag.
        redirect: "manual",
      });
    } catch (e) {
      throw new GitHubError(0, `GitHub could not be reached (${(e as Error).message}).`);
    }
    if ((res.status >= 300 && res.status < 400) || (res.type as string) === "opaqueredirect") {
      await res.body?.cancel().catch(() => undefined);
      throw new GitHubError(res.status || 302, "GitHub answered with a redirect (was the repository renamed or moved? Check GITHUB_REPO). The studio does not follow redirects with its token.");
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const msg = (data as { message?: string } | null)?.message ?? `HTTP ${res.status}`;
      throw new GitHubError(res.status, msg, data);
    }
    return data as T;
  }

  /** Start the site's deploy workflow on the branch. GitHub answers 204 and queues a run. */
  async dispatch(): Promise<void> {
    await this.request("POST", `/actions/workflows/${encodeURIComponent(this.workflow)}/dispatches`, { ref: this.branch });
  }

  /** The newest run of the deploy workflow created at or after `since` (ISO), if any. */
  async runSince(sinceIso: string): Promise<{ status: string; conclusion: string | null; url: string } | null> {
    const t = Date.parse(sinceIso);
    const since = new Date(t).toISOString().slice(0, 19) + "Z"; // GitHub's precision
    const r = await this.request<{ workflow_runs: { status: string; conclusion: string | null; html_url: string; created_at: string }[] }>(
      "GET",
      `/actions/workflows/${encodeURIComponent(this.workflow)}/runs?branch=${encodeURIComponent(this.branch)}&created=${encodeURIComponent(">=" + since)}&per_page=5`,
    );
    const run = (r.workflow_runs ?? []).filter((x) => Date.parse(x.created_at) >= t - 1000).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
    return run ? { status: run.status, conclusion: run.conclusion, url: run.html_url } : null;
  }
}
