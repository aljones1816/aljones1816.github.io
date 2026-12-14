/**
 * A local stand-in for the GitHub REST API, backed by a real git repository on disk, so publish
 * tests prove what actually lands: the commit, its parent, its tree and every file's bytes.
 *
 * Implements only what src/github.ts calls, with GitHub's semantics where they matter:
 *   GET   /repos/:o/:r/git/ref/heads/:branch
 *   PATCH /repos/:o/:r/git/refs/heads/:branch      fast-forward only unless force (422 otherwise)
 *   GET   /repos/:o/:r/git/commits/:sha
 *   POST  /repos/:o/:r/git/blobs                   {content, encoding: base64|utf-8}
 *   POST  /repos/:o/:r/git/trees                   {base_tree, tree: [{path, mode, type, sha|content}]}
 *                                                  sha: null deletes; deleting a missing path is a 422
 *   POST  /repos/:o/:r/git/commits                 {message, tree, parents}
 *   GET   /repos/:o/:r/contents/:path?ref=          file (sha + base64 content) or directory listing
 *   GET   /repos/:o/:r/commits?sha=&path=&per_page=
 *   GET   /repos/:o/:r/actions/runs?head_sha=
 * Authorization must be `Bearer <token>`; anything else is a 401.
 *
 * Fault injection: `hooks.before(req)` can answer instead (a 500 midway), `hooks.after(req, res)`
 * runs after a write is applied (move the branch, drop the answer). Every request is logged.
 */
import http from "node:http";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
}

export interface Hooks {
  /** Return a response to send instead of handling the request. */
  before?: (req: FakeRequest) => { status: number; body?: unknown } | "drop" | void;
  /** Called after a request was handled; return "drop" to destroy the socket instead of answering. */
  after?: (req: FakeRequest, res: { status: number; body: unknown }) => "drop" | void;
}

const AUTHOR = { GIT_AUTHOR_NAME: "Fake GitHub", GIT_AUTHOR_EMAIL: "fake@example.invalid", GIT_COMMITTER_NAME: "Fake GitHub", GIT_COMMITTER_EMAIL: "fake@example.invalid", GIT_AUTHOR_DATE: "2026-12-14T12:00:00Z", GIT_COMMITTER_DATE: "2026-12-14T12:00:00Z" };

export class FakeGitHub {
  dir: string;
  server!: http.Server;
  url = "";
  log: FakeRequest[] = [];
  hooks: Hooks = {};
  readonly owner = "alan";
  readonly repo = "site";
  readonly token = "test-github-token-not-real";
  branch = "main";

  constructor() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-github-"));
    this.git(["init", "-q", "-b", this.branch]);
    this.git(["config", "user.name", "Fake"]);
    this.git(["config", "user.email", "fake@example.invalid"]);
  }

  git(args: string[], input?: string | Buffer, env: Record<string, string> = {}): string {
    return execFileSync("git", args, { cwd: this.dir, input, env: { ...process.env, ...AUTHOR, ...env }, maxBuffer: 256 * 1024 * 1024 }).toString();
  }
  gitBuf(args: string[]): Buffer {
    return execFileSync("git", args, { cwd: this.dir, maxBuffer: 256 * 1024 * 1024 });
  }

  /** Commit files directly on the branch (Alan pushing code). */
  pushFiles(files: Record<string, string | Buffer | null>, message = "Commit from elsewhere"): string {
    const index = path.join(this.dir, ".git", `idx-${Math.random().toString(36).slice(2)}`);
    const env = { GIT_INDEX_FILE: index };
    const head = this.head();
    if (head) this.git(["read-tree", head], undefined, env);
    for (const [p, c] of Object.entries(files)) {
      if (c === null) this.git(["update-index", "--force-remove", p], undefined, env);
      else {
        const sha = this.git(["hash-object", "-w", "--stdin"], c).trim();
        this.git(["update-index", "--add", "--cacheinfo", `100644,${sha},${p}`], undefined, env);
      }
    }
    const tree = this.git(["write-tree"], undefined, env).trim();
    fs.rmSync(index, { force: true });
    const commit = this.git(["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message]).trim();
    this.git(["update-ref", `refs/heads/${this.branch}`, commit, ...(head ? [head] : [])]);
    return commit;
  }

  head(): string | null {
    try {
      return this.git(["rev-parse", "--verify", "-q", `refs/heads/${this.branch}`]).trim() || null;
    } catch {
      return null;
    }
  }
  /** Files (path → bytes) in a commit's tree. */
  tree(ref = this.head()!): Map<string, Buffer> {
    const out = new Map<string, Buffer>();
    for (const line of this.git(["ls-tree", "-r", "-z", ref]).split("\0").filter(Boolean)) {
      const [meta, p] = line.split("\t");
      out.set(p, this.gitBuf(["cat-file", "blob", meta.split(" ")[2]]));
    }
    return out;
  }
  commitCount(ref = this.head()!): number {
    return Number(this.git(["rev-list", "--count", ref]).trim());
  }
  message(ref = this.head()!): string {
    return this.git(["log", "-1", "--format=%B", ref]);
  }
  parents(ref = this.head()!): string[] {
    return this.git(["log", "-1", "--format=%P", ref]).trim().split(" ").filter(Boolean);
  }
  /** Paths changed by a commit relative to its parent. */
  changed(ref = this.head()!): { status: string; path: string }[] {
    return this.git(["diff-tree", "--no-commit-id", "-r", "--name-status", "--root", ref])
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [status, p] = l.split("\t");
        return { status, path: p };
      });
  }
  /** Every byte a commit introduced (blobs of added or modified paths), concatenated. */
  introducedBytes(ref = this.head()!): Buffer {
    const parts: Buffer[] = [Buffer.from(this.message(ref))];
    for (const c of this.changed(ref)) if (c.status !== "D") parts.push(Buffer.from(c.path), this.gitBuf(["cat-file", "blob", `${ref}:${c.path}`]));
    return Buffer.concat(parts);
  }

  requests(filter?: (r: FakeRequest) => boolean) {
    return filter ? this.log.filter(filter) : this.log;
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    const a = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${a.port}`;
  }
  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
    this.server.closeAllConnections?.();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const u = new URL(req.url ?? "/", "http://x");
    let body: any = null;
    if (chunks.length) {
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = Buffer.concat(chunks).toString("utf8");
      }
    }
    const fr: FakeRequest = { method: req.method ?? "GET", path: u.pathname, query: u.searchParams, body };
    this.log.push(fr);
    const send = (status: number, payload: unknown) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(payload));
    };
    if (req.headers.authorization !== `Bearer ${this.token}`) return send(401, { message: "Bad credentials" });
    if (!/survey-studio/.test(String(req.headers["user-agent"] ?? ""))) return send(403, { message: "User-Agent required" });
    const pre = this.hooks.before?.(fr);
    if (pre === "drop") return req.socket.destroy();
    if (pre) return send(pre.status, pre.body ?? { message: "Injected failure" });
    let out: { status: number; body: unknown };
    try {
      out = this.route(fr);
    } catch (e) {
      out = { status: 500, body: { message: `fake github: ${(e as Error).message}` } };
    }
    if (this.hooks.after?.(fr, out) === "drop") return req.socket.destroy();
    send(out.status, out.body);
  }

  private route(r: FakeRequest): { status: number; body: unknown } {
    const prefix = `/repos/${this.owner}/${this.repo}`;
    if (!r.path.startsWith(prefix + "/")) return { status: 404, body: { message: "Not Found" } };
    const p = r.path.slice(prefix.length);
    const notFound = { status: 404, body: { message: "Not Found" } };
    let m: RegExpExecArray | null;

    if (r.method === "GET" && (m = /^\/git\/ref\/heads\/(.+)$/.exec(p))) {
      if (m[1] !== this.branch) return notFound;
      const head = this.head();
      return head ? { status: 200, body: { ref: `refs/heads/${this.branch}`, object: { sha: head, type: "commit" } } } : notFound;
    }
    if (r.method === "PATCH" && (m = /^\/git\/refs\/heads\/(.+)$/.exec(p))) {
      if (m[1] !== this.branch) return { status: 422, body: { message: "Reference does not exist" } };
      const head = this.head()!;
      const sha = String(r.body?.sha ?? "");
      if (!this.exists(sha, "commit")) return { status: 422, body: { message: "Object does not exist" } };
      if (!r.body?.force) {
        try {
          this.git(["merge-base", "--is-ancestor", head, sha]);
        } catch {
          return { status: 422, body: { message: "Update is not a fast forward" } };
        }
      }
      this.git(["update-ref", `refs/heads/${this.branch}`, sha, head]);
      return { status: 200, body: { ref: `refs/heads/${this.branch}`, object: { sha, type: "commit" } } };
    }
    if (r.method === "GET" && (m = /^\/git\/commits\/([0-9a-f]{40})$/.exec(p))) {
      if (!this.exists(m[1], "commit")) return notFound;
      const tree = this.git(["rev-parse", `${m[1]}^{tree}`]).trim();
      return { status: 200, body: { sha: m[1], tree: { sha: tree }, message: this.message(m[1]).replace(/\n$/, ""), parents: this.parents(m[1]).map((sha) => ({ sha })) } };
    }
    if (r.method === "POST" && p === "/git/blobs") {
      const enc = r.body?.encoding ?? "utf-8";
      const content = Buffer.from(String(r.body?.content ?? ""), enc === "base64" ? "base64" : "utf8");
      const sha = this.git(["hash-object", "-w", "--stdin"], content).trim();
      return { status: 201, body: { sha, url: `${prefix}/git/blobs/${sha}` } };
    }
    if (r.method === "POST" && p === "/git/trees") {
      const index = path.join(this.dir, ".git", `idx-${Math.random().toString(36).slice(2)}`);
      const env = { GIT_INDEX_FILE: index };
      try {
        if (r.body?.base_tree) {
          if (!this.exists(r.body.base_tree, "tree")) return { status: 422, body: { message: "Invalid base_tree" } };
          this.git(["read-tree", r.body.base_tree], undefined, env);
        }
        const present = new Set(this.git(["ls-files", "-z"], undefined, env).split("\0").filter(Boolean));
        for (const e of r.body?.tree ?? []) {
          if (typeof e.path !== "string" || e.path.startsWith("/") || e.path.split("/").includes("..")) return { status: 422, body: { message: `Invalid path ${e.path}` } };
          if (e.sha === null) {
            if (!present.has(e.path)) return { status: 422, body: { message: `GitRPC::BadObjectState: ${e.path} does not exist` } };
            this.git(["update-index", "--force-remove", e.path], undefined, env);
            present.delete(e.path);
            continue;
          }
          let sha = e.sha as string | undefined;
          if (typeof e.content === "string") sha = this.git(["hash-object", "-w", "--stdin"], Buffer.from(e.content, "utf8")).trim();
          if (!sha || !this.exists(sha, "blob")) return { status: 422, body: { message: `Tree entry ${e.path}: blob does not exist` } };
          this.git(["update-index", "--add", "--cacheinfo", `${e.mode ?? "100644"},${sha},${e.path}`], undefined, env);
          present.add(e.path);
        }
        const tree = this.git(["write-tree"], undefined, env).trim();
        return { status: 201, body: { sha: tree } };
      } finally {
        fs.rmSync(index, { force: true });
      }
    }
    if (r.method === "POST" && p === "/git/commits") {
      const tree = String(r.body?.tree ?? "");
      if (!this.exists(tree, "tree")) return { status: 422, body: { message: "Tree does not exist" } };
      const parents: string[] = r.body?.parents ?? [];
      for (const x of parents) if (!this.exists(x, "commit")) return { status: 422, body: { message: "Parent does not exist" } };
      const sha = this.git(["commit-tree", tree, ...parents.flatMap((x) => ["-p", x]), "-F", "-"], String(r.body?.message ?? "")).trim();
      return { status: 201, body: { sha, tree: { sha: tree } } };
    }
    if (r.method === "GET" && (m = /^\/contents\/(.+)$/.exec(p))) {
      const file = decodeURIComponent(m[1]);
      const ref = r.query.get("ref") ?? this.head()!;
      let type: string;
      try {
        type = this.git(["cat-file", "-t", `${ref}:${file}`]).trim();
      } catch {
        return notFound;
      }
      if (type === "tree") {
        const entries = this.git(["ls-tree", "-z", `${ref}:${file}`])
          .split("\0")
          .filter(Boolean)
          .map((l) => {
            const [meta, name] = l.split("\t");
            const [, t, sha] = meta.split(" ");
            return { name, path: `${file}/${name}`, sha, type: t === "tree" ? "dir" : "file" };
          });
        return { status: 200, body: entries };
      }
      const sha = this.git(["rev-parse", `${ref}:${file}`]).trim();
      const content = this.gitBuf(["cat-file", "blob", sha]);
      return { status: 200, body: { type: "file", path: file, sha, size: content.length, encoding: "base64", content: content.toString("base64").replace(/.{60}/g, "$&\n") } };
    }
    if (r.method === "GET" && p === "/commits") {
      const ref = r.query.get("sha") ?? this.branch;
      const n = Number(r.query.get("per_page") ?? "30");
      const file = r.query.get("path");
      const out = this.git(["log", `-n${n}`, "--format=%H%x00%B%x1e", ref, ...(file ? ["--", file] : [])]);
      const list = out
        .split("\x1e")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          const [sha, message] = s.split("\0");
          return { sha, commit: { message: message.replace(/\n$/, "") } };
        });
      return { status: 200, body: list };
    }
    if (r.method === "GET" && p === "/actions/runs") {
      const sha = r.query.get("head_sha");
      return { status: 200, body: { total_count: sha ? 1 : 0, workflow_runs: sha ? [{ status: "completed", conclusion: "success", html_url: `https://github.com/${this.owner}/${this.repo}/actions/runs/1`, head_sha: sha }] : [] } };
    }
    return notFound;
  }

  private exists(sha: string, type: string): boolean {
    if (!/^[0-9a-f]{40}$/.test(sha)) return false;
    try {
      return this.git(["cat-file", "-t", sha]).trim() === type;
    } catch {
      return false;
    }
  }
}
