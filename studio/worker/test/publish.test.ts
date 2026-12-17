/**
 * Publishing with the studio as the content store: a publish records the public revision (and the
 * redirect a rename needs) in D1, then asks GitHub to run the site's deploy workflow. GitHub is a
 * stub here (the Worker's outbound fetch), so every test sees exactly which requests were made.
 * Covers: first publish, idempotent retry, updates, renames (redirects, no chains, a page that
 * exists again), unpublish, a rebuild that cannot be started (publish still recorded), local dev
 * without a token, refused documents and images, deploy status, deleting a published document,
 * and the nightly backup.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "./harness.ts";
import { testImage } from "./images.ts";
import { backup, KEEP_DAYS } from "../src/backup.ts";

interface Req {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}
const gh = {
  requests: [] as Req[],
  /** Status for the next dispatch (204: queued). */
  dispatchStatus: 204,
  runs: [] as { status: string; conclusion: string | null; html_url: string; created_at: string }[],
};
const stubFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const headers = new Headers(init?.headers);
  gh.requests.push({ method: init?.method ?? "GET", url, auth: headers.get("Authorization"), body: init?.body ? JSON.parse(String(init.body)) : null });
  if (url.includes("/dispatches")) return new Response(gh.dispatchStatus === 204 ? null : JSON.stringify({ message: "Resource not accessible by personal access token" }), { status: gh.dispatchStatus });
  if (url.includes("/runs?")) return Response.json({ workflow_runs: gh.runs });
  return new Response("not stubbed", { status: 500 });
};

const REPO = "aljones1816/aljones1816.github.io";
let h: Harness;
let local: Harness;
beforeAll(async () => {
  h = await harness({ fetch: stubFetch }, { GITHUB_TOKEN: "ghp_test_token", GITHUB_REPO: REPO, GITHUB_API_URL: "http://127.0.0.1:9", GITHUB_BRANCH: "master", GITHUB_WORKFLOW: "site-deploy.yml", PUBLIC_SITE_URL: "https://alanjones.dev" });
  local = await harness({ fetch: stubFetch }); // no GitHub settings: local development
});
afterAll(async () => {
  await h?.dispose();
  await local?.dispose();
});
beforeEach(async () => {
  await h.reset();
  await local.reset();
  gh.requests = [];
  gh.dispatchStatus = 204;
  gh.runs = [];
});

const NOTE = (title: string, body = "Body.", extra = "") => `---\ntitle: "${title}"\ndescription: "About ${title}"\ndate: 2026-12-14\ntags: []${extra}\n---\n\n${body}\n`;

async function createDoc(x: Harness, id: string, slug: string, source: string, collection = "notes") {
  const c = await x.call("POST", "/api/documents", { id, collection, slug, source });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  return c.body.version as number;
}
async function version(x: Harness, id: string) {
  return (await x.call("GET", `/api/documents/${id}`)).body.version as number;
}
const publish = (x: Harness, id: string, baseVersion: number, extra: Record<string, unknown> = {}) => x.call("POST", `/api/documents/${id}/publish`, { baseVersion, ...extra });
const redirects = async (x: Harness) => (await x.db.prepare("SELECT from_path, to_path FROM redirects ORDER BY from_path").all<{ from_path: string; to_path: string }>()).results;
const dispatches = () => gh.requests.filter((r) => r.url.includes("/dispatches"));

describe("publish", () => {
  it("records the public revision and starts one site rebuild", async () => {
    const v = await createDoc(h, "n1", "first", NOTE("First"));
    const r = await publish(h, "n1", v, { publishId: "pub_1" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ publishId: "pub_1", kind: "publish", status: "recorded", url: "https://alanjones.dev/notes/first/", docStatus: "published", rebuild: { started: true, error: null }, redirect: null });
    const d = (await h.call("GET", "/api/documents/n1")).body;
    expect(d).toMatchObject({ status: "published", version: v + 1, publishedSource: NOTE("First"), publishedPath: "src/content/notes/first.md" });
    // Exactly one request to GitHub: the dispatch of the deploy workflow on master, with the token.
    expect(gh.requests).toHaveLength(1);
    expect(gh.requests[0]).toMatchObject({ method: "POST", url: `http://127.0.0.1:9/repos/${REPO}/actions/workflows/site-deploy.yml/dispatches`, auth: "Bearer ghp_test_token", body: { ref: "master" } });
  });

  it("answers a retried publish id with the same result, recording and rebuilding once", async () => {
    const v = await createDoc(h, "n1", "first", NOTE("First"));
    const a = await publish(h, "n1", v, { publishId: "pub_1" });
    const b = await publish(h, "n1", v, { publishId: "pub_1" });
    expect(b.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(dispatches()).toHaveLength(1);
    const revs = (await h.call("GET", "/api/documents/n1/revisions")).body as { kind: string }[];
    expect(revs.filter((x) => x.kind === "publish")).toHaveLength(1);
    expect((await publish(h, "other", 1, { publishId: "pub_1" })).status).toBe(409);
  });

  it("refuses a stale version and a document the site would hide, recording nothing", async () => {
    const v = await createDoc(h, "n1", "first", NOTE("First"));
    expect((await h.call("PUT", "/api/documents/n1/draft", { source: NOTE("First", "Newer."), baseVersion: v })).status).toBe(200);
    const stale = await publish(h, "n1", v);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("changed");
    await createDoc(h, "n2", "hidden", NOTE("Hidden", "x", "\ndraft: true"));
    const hidden = await publish(h, "n2", 1);
    expect(hidden.status).toBe(422);
    expect(await h.db.prepare("SELECT count(*) AS n FROM publish_jobs").first<{ n: number }>()).toEqual({ n: 0 });
    expect(gh.requests).toHaveLength(0);
  });

  it("on a rename, redirects the old URL to the new one, without chains, and drops a redirect away from a page that exists again", async () => {
    let v = await createDoc(h, "n1", "alpha", NOTE("A"));
    await publish(h, "n1", v);
    v = (await h.call("PUT", "/api/documents/n1/draft", { source: NOTE("A"), baseVersion: await version(h, "n1"), slug: "beta", checkpoint: true })).body.version;
    const r1 = await publish(h, "n1", v);
    expect(r1.body.redirect).toEqual({ from: "/notes/alpha/", to: "/notes/beta/" });
    expect(await redirects(h)).toEqual([{ from_path: "/notes/alpha", to_path: "/notes/beta/" }]);
    v = (await h.call("PUT", "/api/documents/n1/draft", { source: NOTE("A"), baseVersion: await version(h, "n1"), slug: "gamma", checkpoint: true })).body.version;
    await publish(h, "n1", v);
    expect(await redirects(h)).toEqual([
      { from_path: "/notes/alpha", to_path: "/notes/gamma/" },
      { from_path: "/notes/beta", to_path: "/notes/gamma/" },
    ]);
    // Back to the first name: that page exists again, so nothing redirects away from it.
    v = (await h.call("PUT", "/api/documents/n1/draft", { source: NOTE("A"), baseVersion: await version(h, "n1"), slug: "alpha", checkpoint: true })).body.version;
    await publish(h, "n1", v);
    expect(await redirects(h)).toEqual([
      { from_path: "/notes/beta", to_path: "/notes/alpha/" },
      { from_path: "/notes/gamma", to_path: "/notes/alpha/" },
    ]);
  });

  it("unpublishes: the public copy is cleared, the draft stays, and the site rebuilds", async () => {
    const v = await createDoc(h, "n1", "first", NOTE("First"));
    await publish(h, "n1", v);
    const r = await publish(h, "n1", await version(h, "n1"), { kind: "unpublish" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ kind: "unpublish", docStatus: "draft", rebuild: { started: true } });
    const d = (await h.call("GET", "/api/documents/n1")).body;
    expect(d).toMatchObject({ status: "draft", publishedSource: null, source: NOTE("First") });
    expect(dispatches()).toHaveLength(2);
    expect((await publish(h, "n1", d.version, { kind: "unpublish" })).status).toBe(409);
  });

  it("keeps the publish when GitHub refuses to start the rebuild, and says why; /api/rebuild tries again", async () => {
    const v = await createDoc(h, "n1", "first", NOTE("First"));
    gh.dispatchStatus = 403;
    const r = await publish(h, "n1", v);
    expect(r.status).toBe(200);
    expect(r.body.docStatus).toBe("published");
    expect(r.body.rebuild.started).toBe(false);
    expect(r.body.rebuild.error).toMatch(/Actions: read and write/);
    gh.dispatchStatus = 204;
    const again = await h.call("POST", "/api/rebuild");
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ started: true, error: null });
  });

  it("records without a rebuild in local development (no GitHub settings), and never calls out", async () => {
    const v = await createDoc(local, "n1", "first", NOTE("First"));
    const r = await publish(local, "n1", v);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ docStatus: "published", rebuild: { started: false, error: "not_configured" } });
    expect((await local.call("POST", "/api/rebuild")).body).toEqual({ started: false, error: "not_configured" });
    expect(gh.requests).toHaveLength(0);
  });

  it("refuses an image that is missing, unfinished or without alt text, and records the images it publishes", async () => {
    const img = testImage([320, 640]);
    const ref = `![A gull](/media/${img.id}/${img.files[0].name})`;
    const v = await createDoc(h, "n1", "first", NOTE("First", ref));
    const missing = await publish(h, "n1", v);
    expect(missing.status).toBe(422);
    expect(missing.body.error).toBe("media_missing");
    const created = await h.call("POST", "/api/media", { id: img.id, originalName: "photo.png", originalType: "image/png", originalBytes: img.original.byteLength, width: img.files.at(-1)!.width + 7, height: 40, alt: "A gull", files: img.files.map((f) => ({ name: f.name, width: f.width, height: f.height, type: f.type, bytes: f.bytes.byteLength })) });
    expect([200, 201]).toContain(created.status);
    expect((await publish(h, "n1", v)).body.error).toBe("media_incomplete");
    for (const f of img.files) expect((await h.put(`/api/media/${img.id}/files/${f.name}`, f.bytes, f.type)).status).toBe(200);
    expect((await h.put(`/api/media/${img.id}/files/orig`, img.original, "image/png")).status).toBe(200);
    const ok = await publish(h, "n1", v);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await h.db.prepare("SELECT published_media AS m FROM documents WHERE id = 'n1'").first<{ m: string }>()).toEqual({ m: JSON.stringify([img.id]) });
    const noAlt = await createDoc(h, "n2", "second", NOTE("Second", `![](/media/${img.id}/${img.files[0].name})`));
    expect((await publish(h, "n2", noAlt)).body.error).toBe("alt_missing");
  });
});

describe("deploy status", () => {
  it("reports the newest deploy run started since the publish", async () => {
    const v = await createDoc(h, "n1", "first", NOTE("First"));
    const p = await publish(h, "n1", v, { publishId: "pub_1" });
    const at = (ms: number) => new Date(h.clock.now + ms).toISOString().slice(0, 19) + "Z";
    gh.runs = [
      { status: "completed", conclusion: "cancelled", html_url: "https://github.com/x/runs/1", created_at: at(2_000) },
      { status: "in_progress", conclusion: null, html_url: "https://github.com/x/runs/2", created_at: at(9_000) },
      { status: "completed", conclusion: "success", html_url: "https://github.com/x/runs/0", created_at: at(-60_000) },
    ];
    const s = await h.call("GET", "/api/publish/pub_1/deploy");
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ publishId: p.body.publishId, run: { status: "in_progress", conclusion: null, url: "https://github.com/x/runs/2" } });
    const runsReq = gh.requests.find((r) => r.url.includes("/runs?"))!;
    expect(runsReq.url).toContain("/actions/workflows/site-deploy.yml/runs?branch=master&created=%3E%3D2026-12-14T12%3A00%3A00Z");
    expect((await h.call("GET", "/api/publish/pub_nope/deploy")).status).toBe(404);
  });
});

describe("deleting a published document", () => {
  it("deletes it, drops redirects to it, and rebuilds the site", async () => {
    let v = await createDoc(h, "n1", "alpha", NOTE("A"));
    await publish(h, "n1", v);
    v = (await h.call("PUT", "/api/documents/n1/draft", { source: NOTE("A"), baseVersion: await version(h, "n1"), slug: "beta", checkpoint: true })).body.version;
    await publish(h, "n1", v);
    expect(await redirects(h)).toHaveLength(1);
    gh.requests = [];
    const r = await h.call("DELETE", `/api/documents/n1?version=${await version(h, "n1")}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ deleted: true, wasPublished: true, rebuild: { started: true } });
    expect(await redirects(h)).toEqual([]);
    expect(dispatches()).toHaveLength(1);
  });

  it("does not rebuild for a draft that was never public", async () => {
    const v = await createDoc(h, "n1", "alpha", NOTE("A"));
    const r = await h.call("DELETE", `/api/documents/n1?version=${v}`);
    expect(r.body).toMatchObject({ deleted: true, wasPublished: false, rebuild: null });
    expect(gh.requests).toHaveLength(0);
  });
});

describe("nightly backup", () => {
  it("writes the full export to R2 and keeps the last KEEP_DAYS days", async () => {
    const v = await createDoc(h, "n1", "first", NOTE("First"));
    await publish(h, "n1", v);
    const day = 86_400_000;
    const old = new Date(h.clock.now - (KEEP_DAYS + 2) * day).toISOString().slice(0, 10);
    const recent = new Date(h.clock.now - 3 * day).toISOString().slice(0, 10);
    await h.env.MEDIA.put(`backups/survey-studio-${old}.json`, "{}");
    await h.env.MEDIA.put(`backups/survey-studio-${recent}.json`, "{}");
    const r = await backup(h.db, h.env.MEDIA, h.clock.now);
    expect(r.key).toBe("backups/survey-studio-2026-12-14.json");
    expect(r.removed).toEqual([`backups/survey-studio-${old}.json`]);
    const obj = await h.env.MEDIA.get(r.key);
    const data = JSON.parse(await obj!.text());
    expect(data.documents.map((d: { slug: string }) => d.slug)).toEqual(["first"]);
    expect(data.revisions.length).toBeGreaterThanOrEqual(2);
    expect(data).toHaveProperty("redirects");
    expect(data).toHaveProperty("media");
    expect(await h.env.MEDIA.head(`backups/survey-studio-${recent}.json`)).not.toBeNull();
    expect(await h.env.MEDIA.head(`backups/survey-studio-${old}.json`)).toBeNull();
    for (const k of ["backups/survey-studio-2026-12-14.json", `backups/survey-studio-${recent}.json`]) await h.env.MEDIA.delete(k);
  });
});
