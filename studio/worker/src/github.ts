/**
 * The few GitHub REST endpoints publishing needs (Git Data API + one contents read + one commit
 * search), over fetch. No SDK. The token comes from the Worker secret GITHUB_TOKEN and is only ever
 * sent to GITHUB_API_URL; it is never returned to a client or logged.
 *
 * Every call is one subrequest. Workers Free allows 50 per invocation, so callers budget them
 * (src/publish.ts): a commit step costs at most ~8 per attempt, a blob batch at most BLOB_BATCH.
 */
import { HttpError } from "./http.ts";

export interface GitHubEnv {
  GITHUB_TOKEN?: string;
  /** "owner/name" */
  GITHUB_REPO?: string;
  GITHUB_BRANCH?: string;
  /** Default https://api.github.com. Tests point it at the local fake (test/fake-github.ts). */
  GITHUB_API_URL?: string;
}

export interface TreeEntry {
  path: string;
  mode: "100644";
  type: "blob";
  /** Existing blob, or null to delete the path. */
  sha?: string | null;
  /** Inline UTF-8 text (GitHub creates the blob). */
  content?: string;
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
  private base: string;
  /** Requests made by this client (subrequest accounting, asserted in tests). */
  calls = 0;

  constructor(
    private env: GitHubEnv,
    private f: typeof fetch = (...a) => fetch(...a),
  ) {
    if (!configured(env)) throw new HttpError(503, "publishing_not_configured", "Publishing is not set up: the studio has no GitHub token. See studio/docs/PUBLISHING.md.");
    this.repo = env.GITHUB_REPO!;
    this.branch = env.GITHUB_BRANCH || "main";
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

  async headSha(): Promise<string> {
    const r = await this.request<{ object: { sha: string } }>("GET", `/git/ref/heads/${encodeURIComponent(this.branch)}`);
    return r.object.sha;
  }

  getCommit(sha: string) {
    return this.request<{ sha: string; tree: { sha: string }; message: string; parents: { sha: string }[] }>("GET", `/git/commits/${sha}`);
  }

  /** Create a blob from base64 already encoded by the caller (the JSON body is built as a string). */
  async createBlob(base64: string): Promise<string> {
    const r = await this.request<{ sha: string }>("POST", "/git/blobs", `{"encoding":"base64","content":"${base64}"}`);
    return r.sha;
  }

  async createTree(baseTree: string, entries: TreeEntry[]): Promise<string> {
    const r = await this.request<{ sha: string }>("POST", "/git/trees", { base_tree: baseTree, tree: entries });
    return r.sha;
  }

  async createCommit(message: string, tree: string, parent: string): Promise<string> {
    const r = await this.request<{ sha: string }>("POST", "/git/commits", { message, tree, parents: [parent] });
    return r.sha;
  }

  /** Fast-forward only. Never force: a non-fast-forward is reported as `false`, not overwritten. */
  async updateRef(sha: string): Promise<boolean> {
    try {
      await this.request("PATCH", `/git/refs/heads/${encodeURIComponent(this.branch)}`, { sha, force: false });
      return true;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 422 && /fast[- ]forward|not a fast/i.test(e.message)) return false;
      throw e;
    }
  }

  /** The blob sha (and, for small files, the content) of a path at a commit, or null if absent. */
  async file(path: string, ref: string): Promise<{ sha: string; content: string | null } | null> {
    try {
      const r = await this.request<{ type: string; sha: string; content?: string; encoding?: string }>("GET", `/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`, undefined, "application/vnd.github.object+json");
      if (r.type !== "file") throw new GitHubError(409, `${path} is not a file in the repository.`);
      return { sha: r.sha, content: r.encoding === "base64" && typeof r.content === "string" ? decodeBase64Utf8(r.content) : null };
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }

  /** Recent commits on the branch that touched `path`, newest first (sha + message). */
  async commitsTouching(path: string, perPage = 10): Promise<{ sha: string; message: string }[]> {
    const r = await this.request<{ sha: string; commit: { message: string } }[]>("GET", `/commits?sha=${encodeURIComponent(this.branch)}&path=${encodeURIComponent(path)}&per_page=${perPage}`);
    return r.map((c) => ({ sha: c.sha, message: c.commit.message }));
  }

  /** The newest Actions run for a commit, if any (rebuild status). */
  async runFor(sha: string): Promise<{ status: string; conclusion: string | null; url: string } | null> {
    const r = await this.request<{ workflow_runs: { status: string; conclusion: string | null; html_url: string }[] }>("GET", `/actions/runs?head_sha=${sha}&per_page=1`);
    const run = r.workflow_runs?.[0];
    return run ? { status: run.status, conclusion: run.conclusion, url: run.html_url } : null;
  }
}

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** Base64 of bytes: native where the runtime has it (workerd, Node), else a chunked btoa. */
export function toBase64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof native === "function") return native.call(bytes);
  const B = (globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (B) return B.from(bytes).toString("base64");
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
  return btoa(s);
}

/** Git's blob id: SHA-1 of "blob <size>\0" + bytes, lowercase hex. */
export async function gitBlobSha(content: Uint8Array | string): Promise<string> {
  const body = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const head = new TextEncoder().encode(`blob ${body.byteLength}\u0000`);
  const all = new Uint8Array(head.byteLength + body.byteLength);
  all.set(head, 0);
  all.set(body, head.byteLength);
  const d = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  let s = "";
  for (const b of d) s += b.toString(16).padStart(2, "0");
  return s;
}
