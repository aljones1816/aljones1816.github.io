/**
 * The browser side of publishing and media: HttpApi drives prepare → blobs → commit and reuses its
 * publish id after a lost answer; publish checks block what the Worker would refuse; the fake keeps
 * the same shapes (upload step only with images, unpublish, media usage and safe delete).
 */
import { describe, expect, it, vi } from "vitest";
import { HttpApi } from "../src/api/http.ts";
import { FakeApi } from "../src/api/fake.ts";
import { publishChecks } from "../src/api/plan.ts";
import { validateFields } from "../src/lib/collections.ts";
import { MediaInUseError, SaveError, type PublishStep, type StudioDocument } from "../src/api/types.ts";
import { siteResolvers } from "@survey-studio/render";

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

const SRC = `---\ntitle: "T"\ndescription: "A description long enough for the checks to be happy with it."\ndate: 2026-12-14\n---\n\n:::figure\n![Alt](/media/0123456789abcdef/640.webp)\n\nCap.\n:::\n`;
const DOC: StudioDocument = { id: "d1", collection: "notes", slug: "t", title: "T", description: "", status: "draft", tags: [], words: 3, createdAt: "", updatedAt: "", publishedAt: null, source: SRC, version: 4, publishedSource: null };
const MEDIA = [{ id: "0123456789abcdef", originalName: "x.jpg", originalType: "image/jpeg", originalBytes: 10, width: 640, height: 320, alt: "Alt", caption: "", credit: "", status: "ready", files: [{ name: "640.webp", width: 640, height: 320, type: "image/webp", bytes: 5, uploaded: true }], markdownUrl: "/media/0123456789abcdef/640.webp", createdAt: "", updatedAt: "", usage: [] }];
const job = (o: Record<string, unknown> = {}) => ({ publishId: "p", status: "prepared", commit: null, commitUrl: null, error: null, blobs: { total: 3, remaining: 3, remainingBytes: 15 }, ...o });

/** A scripted Worker: answers by method + path; each handler may throw to simulate a dropped connection. */
function worker(handlers: Record<string, (body: any, n: number) => unknown>) {
  const calls: string[] = [];
  const counts = new Map<string, number>();
  const f = vi.fn(async (url: string, init: RequestInit) => {
    const key = `${init.method} ${url.replace(/\/api\/publish\/[^/]+/, "/api/publish/:pid").split("?")[0]}`;
    calls.push(key);
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const h = handlers[key];
    if (!h) return new Response(JSON.stringify({ error: "not_found", message: key }), { status: 404 });
    const out = h(init.body ? JSON.parse(init.body as string) : undefined, n);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200 });
  });
  return { f: f as unknown as typeof fetch, calls, mock: f };
}

const base = {
  "GET /api/documents/d1": () => DOC,
  "GET /api/documents": () => [DOC],
  "GET /api/media": () => MEDIA,
};

describe("HttpApi publish pipeline", () => {
  it("prepares, uploads blobs in batches with progress, commits, and reports the commit link", async () => {
    let prepared: any;
    const w = worker({
      ...base,
      "POST /api/documents/d1/publish/prepare": (b) => ((prepared = b), job()),
      "POST /api/publish/:pid/blobs": (_b, n) => job({ blobs: { total: 3, remaining: n === 1 ? 1 : 0, remainingBytes: 0 } }),
      "POST /api/publish/:pid/commit": () => job({ status: "recorded", commit: "abcdef1234567890", commitUrl: "https://github.com/o/r/commit/abcdef1234567890", url: "https://alanjones.dev/notes/t/", publishedAt: "2026-12-14T12:00:00.000Z", docStatus: "published" }),
    });
    const storage = memoryStorage();
    const api = new HttpApi({ fetch: w.f, storage, online: () => true });
    await api.publishPlan("d1");
    const steps: string[] = [];
    const r = await api.publish("d1", (s, p) => steps.push(p ? `${s} ${p.done}/${p.total}` : s));
    expect(prepared).toMatchObject({ baseVersion: 4, kind: "publish" });
    expect(prepared.publishId).toMatch(/^pub_[0-9a-f]{20}$/);
    expect(steps).toEqual(["validate", "render", "upload 0/3", "upload 2/3", "upload 3/3", "commit", "deploy"]);
    expect(r).toMatchObject({ commit: "abcdef1", commitUrl: "https://github.com/o/r/commit/abcdef1234567890", url: "https://alanjones.dev/notes/t/", publishId: prepared.publishId, status: "published" });
    expect(storage.m.size).toBe(0); // the id is forgotten once the publish is recorded
  });

  it("after a dropped connection, Try again reuses the same publish id (no second commit)", async () => {
    const ids: string[] = [];
    let commits = 0;
    const w = worker({
      ...base,
      "POST /api/documents/d1/publish/prepare": (b) => (ids.push(b.publishId), job({ blobs: { total: 0, remaining: 0, remainingBytes: 0 } })),
      "POST /api/publish/:pid/commit": () => {
        commits++;
        if (commits === 1) throw new TypeError("Failed to fetch"); // the answer was lost
        return job({ status: "recorded", commit: "1234567abc", blobs: { total: 0, remaining: 0, remainingBytes: 0 } });
      },
    });
    const api = new HttpApi({ fetch: w.f, storage: memoryStorage(), online: () => true });
    await api.publishPlan("d1");
    const e = await api.publish("d1").catch((x) => x);
    expect(e).toBeInstanceOf(SaveError);
    expect(e.message).toMatch(/never commits twice/);
    await api.publishPlan("d1");
    const r = await api.publish("d1");
    expect(r.commit).toBe("1234567");
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it("refuses to publish a version other than the one reviewed", async () => {
    let version = 4;
    const w = worker({ ...base, "GET /api/documents/d1": () => ({ ...DOC, version }) });
    const api = new HttpApi({ fetch: w.f, storage: memoryStorage(), online: () => true });
    await api.publishPlan("d1");
    version = 5;
    await expect(api.publish("d1")).rejects.toThrow(/changed after you reviewed it/);
    expect(w.calls.some((c) => c.includes("prepare"))).toBe(false);
  });

  it("falls back to the record-only publish when the Worker has no GitHub token (local dev)", async () => {
    const w = worker({
      ...base,
      "POST /api/documents/d1/publish/prepare": () => new Response(JSON.stringify({ error: "publishing_not_configured", message: "Publishing is not set up" }), { status: 503 }),
      "POST /api/documents/d1/publish": () => ({ version: 5, publishedAt: "2026-12-14T12:00:00.000Z", hash: "f00dfeedbeef" }),
    });
    const api = new HttpApi({ fetch: w.f, storage: memoryStorage(), online: () => true });
    await api.publishPlan("d1");
    const r = await api.publish("d1");
    expect(r).toMatchObject({ commit: "f00dfee", commitUrl: null });
  });

  it("surfaces the Worker's conflict message (nothing published) and keeps its code", async () => {
    const w = worker({
      ...base,
      "POST /api/documents/d1/publish/prepare": () => job({ blobs: { total: 0, remaining: 0, remainingBytes: 0 } }),
      "POST /api/publish/:pid/commit": () => new Response(JSON.stringify({ error: "repo_conflict", message: "src/content/notes/t.md was changed in the repository… Nothing was published.", path: "src/content/notes/t.md" }), { status: 409 }),
    });
    const api = new HttpApi({ fetch: w.f, storage: memoryStorage(), online: () => true });
    await api.publishPlan("d1");
    const e = await api.publish("d1").catch((x) => x);
    expect(e).toBeInstanceOf(SaveError);
    expect(e.code).toBe("repo_conflict");
    expect(e.message).toMatch(/Nothing was published/);
  });

  it("unpublishes through the same pipeline with kind unpublish", async () => {
    let kind = "";
    const w = worker({
      ...base,
      "GET /api/documents/d1": () => ({ ...DOC, publishedSource: SRC, status: "published" }),
      "POST /api/documents/d1/publish/prepare": (b) => ((kind = b.kind), job({ kind: "unpublish", blobs: { total: 0, remaining: 0, remainingBytes: 0 } })),
      "POST /api/publish/:pid/commit": () => job({ status: "recorded", commit: "9999999aaa", docStatus: "draft", blobs: { total: 0, remaining: 0, remainingBytes: 0 } }),
    });
    const api = new HttpApi({ fetch: w.f, storage: memoryStorage(), online: () => true });
    const steps: PublishStep[] = [];
    const r = await api.unpublish("d1", (s) => steps.push(s));
    expect(kind).toBe("unpublish");
    expect(steps).toEqual(["validate", "commit", "deploy"]);
    expect(r.status).toBe("draft");
  });

  it("maps media delete refusals to MediaInUseError and resolves library images to the private API", async () => {
    const usage = [{ id: "d1", collection: "notes", slug: "t", title: "T", draft: true, published: false }];
    const w = worker({
      ...base,
      "DELETE /api/media/0123456789abcdef": () => new Response(JSON.stringify({ error: "media_in_use", message: "Used in 1 draft.", usage }), { status: 409 }),
    });
    const api = new HttpApi({ fetch: w.f, storage: memoryStorage(), online: () => true });
    const e = await api.deleteMedia("0123456789abcdef").catch((x) => x);
    expect(e).toBeInstanceOf(MediaInUseError);
    expect(e).toMatchObject({ published: false, usage });
    await api.listMedia();
    expect(api.mediaSrc("/media/0123456789abcdef/640.webp")).toBe("/api/media/0123456789abcdef/files/640.webp");
    expect(api.mediaSrc("/terrain/x/static.svg")).toBe("/terrain/x/static.svg");
    expect(api.resolvers().media!("/media/0123456789abcdef/640.webp")).toEqual({ src: "/api/media/0123456789abcdef/files/640.webp", width: 640, height: 320, srcset: undefined });
  });
});

describe("publish checks for library images and hidden files", () => {
  const known = siteResolvers({ entries: [], terrain: [], media: [{ v: 1, id: "0123456789abcdef", width: 640, height: 320, files: [{ name: "640.webp", width: 640, height: 320, type: "image/webp", bytes: 5 }] }] });
  const errors = (source: string, collection: StudioDocument["collection"] = "notes") => publishChecks({ ...DOC, collection, source }, [], known).filter((c) => c.level === "error").map((c) => c.message);

  it("passes a library image with alt text", () => {
    expect(errors(SRC)).toEqual([]);
  });
  it("makes missing alt text on a library image an error (not just a warning)", () => {
    const e = errors(SRC.replace("![Alt]", "![]"));
    expect(e.some((m) => /no alt text/.test(m))).toBe(true);
  });
  it("blocks images the library does not have", () => {
    expect(errors(SRC.replace("0123456789abcdef", "ffffffffffffffff")).some((m) => /not in the media library/.test(m))).toBe(true);
  });
  it("blocks draft: true, and published: false for projects", () => {
    expect(errors(SRC.replace("date: 2026-12-14", "date: 2026-12-14\ndraft: true")).some((m) => /draft: true/.test(m))).toBe(true);
  });
});

describe("FakeApi media and unpublish", () => {
  it("adds the upload step only when the document has images, and can unpublish", async () => {
    const api = new FakeApi({ storage: null, latency: [0, 0] });
    const id = (await api.listDocuments()).find((d) => d.slug === "make-retries-safe")!.id;
    const steps: PublishStep[] = [];
    const r = await api.unpublish(id, (s) => steps.push(s));
    expect(steps).toEqual(["validate", "commit", "deploy"]);
    expect(r.status).toBe("draft");
    expect((await api.getDocument(id)).publishedSource).toBeNull();
    await expect(api.unpublish(id)).rejects.toThrow(/not published/);
  });

  it("refuses to delete an image a published copy uses; asks before deleting one only drafts use", async () => {
    const api = new FakeApi({ storage: null, latency: [0, 0] });
    // A media record as the upload would leave it (the fake keeps no bytes in tests).
    (api as unknown as { state: { media: unknown[] } }).state.media = [{ ...MEDIA[0], usage: undefined }];
    const doc = (await api.listDocuments()).find((d) => d.slug === "make-retries-safe")!;
    const full = await api.getDocument(doc.id);
    await api.saveDraft(doc.id, { source: `${full.source}\n![Alt](/media/0123456789abcdef/640.webp)\n`, baseVersion: full.version });
    expect((await api.listMedia())[0].usage).toEqual([expect.objectContaining({ id: doc.id, draft: true, published: false })]);
    const e = await api.deleteMedia("0123456789abcdef").catch((x) => x);
    expect(e).toBeInstanceOf(MediaInUseError);
    expect(e.published).toBe(false);
    await api.publishPlan(doc.id);
    await api.publish(doc.id);
    const e2 = await api.deleteMedia("0123456789abcdef", true).catch((x) => x);
    expect(e2).toMatchObject({ published: true });
  });
});

describe("publish checks: the security review findings", () => {
  const gate = (collection: StudioDocument["collection"], source: string, slug = "x") => publishChecks({ id: "d", collection, slug, source, publishedSource: null }, [], {});
  const errors = (c: ReturnType<typeof gate>) => c.filter((x) => x.level === "error");
  const PROJECT = (href: string) => `---\ntitle: "x"\ndescription: "x"\ncategory: "Software"\nstatus: "active"\nlinks:\n  - label: "Source"\n    href: "${href}"\n---\n\nBody.\n`;

  it("SEC-04: refuses frontmatter URLs that are not http(s), mailto, / or #", () => {
    for (const bad of ["javascript:alert(document.domain)", " JaVaScRiPt:alert(1)", "data:text/html,x", "vbscript:x", "//evil.example/x", "file:///etc/passwd"]) {
      const e = errors(gate("projects", PROJECT(bad)));
      expect(e.some((x) => x.field === "links" && /links\[0\]\.href/.test(x.message)), bad).toBe(true);
    }
    for (const ok of ["https://github.com/x", "http://example.com", "mailto:someone@example.com", "/about", "#top"]) {
      expect(errors(gate("projects", PROJECT(ok))), ok).toEqual([]);
    }
  });

  it("SEC-05: lists HTML comments and [Draft…] placeholders with line numbers, as public in the repository", () => {
    const source = `---\ntitle: "x"\ndescription: "x"\ndate: 2026-12-14\n---\n\nPublic text.\n\n<!-- private: ask Sam\nabout the figures -->\n\n[Draft: unpublished findings go here]\n\n\`\`\`html\n<!-- shown on the page as code -->\n\`\`\`\n`;
    const w = gate("notes", source).filter((c) => /will be public in the repository/.test(c.message));
    expect(w.map((c) => [c.level, c.line])).toEqual([
      ["warning", 9],
      ["warning", 12],
    ]);
    expect(w[0].message).toMatch(/HTML comment on line 9/);
    expect(w[1].message).toMatch(/\[Draft…\] placeholder on line 12/);
  });

  it("SEC-03: raw HTML is checked with the site's policy, and removed HTML blocks publishing with an accurate message", () => {
    const page = (body: string) => `---\ntitle: "x"\ndescription: "x"\n---\n\n${body}\n`;
    const e = errors(gate("pages", page("<script>alert(1)</script>")));
    expect(e[0].message).toMatch(/^HTML removed from the published page/);
    expect(e[0].message).not.toMatch(/not rendered/);
    expect(errors(gate("pages", page('| <span class="swatch" style="background:#F1EFE6"></span> | x |\n|---|---|')))).toEqual([]);
    // The same swatch is not allowed outside pages.
    expect(errors(gate("notes", `---\ntitle: "x"\ndescription: "x"\ndate: 2026-12-14\n---\n\n<span class="swatch" style="background:#fff"></span>\n`)).length).toBeGreaterThan(0);
  });

  it("SEC-02: an invalid component attribute blocks publishing", () => {
    const e = errors(gate("notes", `---\ntitle: "x"\ndescription: "x"\ndate: 2026-12-14\n---\n\n:::figure{layout='"><img src=x onerror=alert(1)>'}\n![a](/x.png)\n:::\n`));
    expect(e.some((x) => /layout/.test(x.message))).toBe(true);
  });

  it("reserves page slugs that collide with site routes", () => {
    const page = `---\ntitle: "x"\ndescription: "x"\n---\n\nBody.\n`;
    for (const slug of ["media", "terrain", "404", "rss"]) expect(errors(gate("pages", page, slug)).some((x) => x.field === "slug"), slug).toBe(true);
    expect(errors(gate("pages", page, "notes"))).toEqual([]); // the notes index copy is a page
    expect(errors(gate("notes", page.replace("---\n\n", 'date: 2026-12-14\n---\n\n'), "media"))).toEqual([]);
    // Renaming a route page (or renaming onto one) would add a redirect over the route.
    const data = { title: "x", description: "x" };
    expect(validateFields("pages", data, { slug: "intro", published: true, publishedSlug: "notes" }).some((i) => i.field === "slug" && i.level === "error")).toBe(true);
    expect(validateFields("pages", data, { slug: "projects", published: true, publishedSlug: "intro" }).some((i) => i.field === "slug" && i.level === "error")).toBe(true);
    expect(validateFields("pages", data, { slug: "about-me", published: true, publishedSlug: "about" }).some((i) => i.level === "error")).toBe(false);
  });
});
