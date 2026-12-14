/**
 * Publishing against a local fake GitHub backed by a real git repository (test/fake-github.ts).
 * Every test inspects the repository itself: which commit landed, on which parent, with which tree
 * and bytes. Covers: a first publish with images, updates that skip known blobs, a branch that moves
 * mid-publish (rebased), a conflicting edit made in git (refused), lost responses (no second
 * commit), failures midway (repository unchanged), a large image set within the subrequest budget,
 * slug renames (redirect map), unpublish, and draft isolation (no other draft's text or media, no
 * originals, ever).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "./harness.ts";
import { FakeGitHub } from "./fake-github.ts";
import { testImage, type TestImage } from "./images.ts";
import { BLOB_BATCH, TRAILER } from "../src/publish.ts";

let h: Harness;
let gh: FakeGitHub;
/** Outbound requests made by the Worker during the current handle() call (subrequest budget). */
const sub = { n: 0, max: 0 };
const countingFetch: typeof fetch = (...a) => {
  sub.n++;
  return fetch(...a);
};

beforeAll(async () => {
  gh = new FakeGitHub();
  await gh.start();
  h = await harness({ fetch: countingFetch }, { GITHUB_TOKEN: gh.token, GITHUB_REPO: `${gh.owner}/${gh.repo}`, GITHUB_API_URL: gh.url, GITHUB_BRANCH: "main", PUBLIC_SITE_URL: "https://alanjones.dev" });
});
afterAll(async () => {
  await h?.dispose();
  await gh?.stop();
});

const EXISTING = `---\ntitle: "Existing"\ndescription: "Already on the site"\ndate: 2026-01-01\n---\n\nPublished long ago.\n`;
let initialHead: string;

beforeEach(async () => {
  await h.reset();
  gh.hooks = {};
  // A fresh repository per test: the site's code, one published note, no redirects file yet.
  gh.git(["update-ref", "-d", "refs/heads/main"]);
  initialHead = gh.pushFiles({ "README.md": "# site\n", "astro.config.mjs": "export default {};\n", "src/content/notes/existing.md": EXISTING }, "Initial site");
  gh.log = [];
  sub.max = 0;
});

/** One Worker call, with its outbound request count recorded. */
async function call(method: string, path: string, body?: unknown) {
  sub.n = 0;
  const r = await h.call(method, path, body);
  sub.max = Math.max(sub.max, sub.n);
  return { ...r, subrequests: sub.n };
}

const NOTE = (title: string, body: string, extra = "") => `---\ntitle: "${title}"\ndescription: "About ${title}"\ndate: 2026-12-14\ntags: []${extra}\n---\n\n${body}\n`;

async function createDoc(id: string, slug: string, source: string, collection = "notes") {
  const c = await h.call("POST", "/api/documents", { id, collection, slug, source });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  return c.body as { version: number };
}
async function save(id: string, source: string, baseVersion: number, extra: Record<string, unknown> = {}) {
  const r = await h.call("PUT", `/api/documents/${id}/draft`, { source, baseVersion, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.version as number;
}
async function version(id: string) {
  return (await h.call("GET", `/api/documents/${id}`)).body.version as number;
}

async function upload(img: TestImage, alt = "") {
  const r = await h.call("POST", "/api/media", { id: img.id, originalName: "photo.png", originalType: "image/png", originalBytes: img.original.byteLength, width: img.files.at(-1)!.width + 7, height: 40, alt, files: img.files.map((f) => ({ name: f.name, width: f.width, height: f.height, type: f.type, bytes: f.bytes.byteLength })) });
  expect([200, 201], JSON.stringify(r.body)).toContain(r.status);
  for (const f of img.files) expect((await h.put(`/api/media/${img.id}/files/${f.name}`, f.bytes, f.type)).status).toBe(200);
  const o = await h.put(`/api/media/${img.id}/files/orig`, img.original, "image/png");
  expect(o.status).toBe(200);
  expect(o.body.media.status).toBe("ready");
}

const figure = (img: TestImage, alt: string) => `:::figure\n![${alt}](/media/${img.id}/${img.files.at(-1)!.name})\n\nA caption.\n:::`;

async function publish(id: string, pid: string, kind: "publish" | "unpublish" = "publish") {
  const v = await version(id);
  const p = await call("POST", `/api/documents/${id}/publish/prepare`, { publishId: pid, baseVersion: v, kind });
  if (p.status !== 200) return p;
  let remaining = p.body.blobs.remaining;
  let calls = 0;
  while (remaining > 0) {
    const b = await call("POST", `/api/publish/${pid}/blobs`);
    if (b.status !== 200) return b;
    expect(b.body.blobs.remaining).toBeLessThan(remaining);
    remaining = b.body.blobs.remaining;
    calls++;
  }
  const c = await call("POST", `/api/publish/${pid}/commit`);
  return { ...c, blobCalls: calls };
}

const text = (b: Buffer | undefined) => b?.toString("utf8");
const trailerCount = () => (gh.git(["log", "--format=%B", "main"]).match(new RegExp(`^${TRAILER}: `, "gm")) ?? []).length;

describe("first publish", () => {
  it("lands one commit on the head with exactly the note, its derivatives and manifests", async () => {
    const a = testImage([640, 1024]);
    const b = testImage([640]);
    await upload(a, "alt a");
    await upload(b, "alt b");
    const src = NOTE("Field notes", `Opening paragraph.\n\n${figure(a, "Granite ledge")}\n\n${figure(b, "Harbour")}`);
    await createDoc("doc1", "field-notes", src);
    const r = await publish("doc1", "pub_first_1");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: "recorded", docStatus: "published", url: "https://alanjones.dev/notes/field-notes/" });
    expect(r.body.commitUrl).toBe(`https://github.com/${gh.owner}/${gh.repo}/commit/${gh.head()}`);

    // One new commit, directly on the old head.
    expect(gh.commitCount()).toBe(2);
    expect(gh.parents()).toEqual([initialHead]);
    expect(gh.message()).toContain(`${TRAILER}: pub_first_1`);
    expect(gh.changed().map((c) => `${c.status} ${c.path}`).sort()).toEqual(
      [
        "A src/content/notes/field-notes.md",
        `A public/media/${a.id}/640.png`,
        `A public/media/${a.id}/1024.png`,
        `A public/media/${a.id}/media.json`,
        `A public/media/${b.id}/640.png`,
        `A public/media/${b.id}/media.json`,
      ].sort(),
    );
    const tree = gh.tree();
    expect(text(tree.get("src/content/notes/field-notes.md"))).toBe(src);
    expect(Buffer.compare(tree.get(`public/media/${a.id}/1024.png`)!, Buffer.from(a.files[1].bytes))).toBe(0);
    const man = JSON.parse(text(tree.get(`public/media/${a.id}/media.json`))!);
    expect(man).toEqual({ v: 1, id: a.id, width: 1031, height: 40, files: [{ name: "640.png", width: 640, height: 30, type: "image/png", bytes: a.files[0].bytes.byteLength }, { name: "1024.png", width: 1024, height: 30, type: "image/png", bytes: a.files[1].bytes.byteLength }] });
    expect(JSON.stringify(man)).not.toContain("alt a"); // alt text lives in the Markdown only
    // The rest of the site is untouched.
    expect(text(tree.get("src/content/notes/existing.md"))).toBe(EXISTING);
    expect(tree.has("src/data/redirects.json")).toBe(false);

    // Recorded in D1: publish revision, commit, hash, status.
    const d = (await h.call("GET", "/api/documents/doc1")).body;
    expect(d).toMatchObject({ status: "published", publishedCommit: gh.head(), publishedPath: "src/content/notes/field-notes.md", publishedSource: src });
    const revs = (await h.call("GET", "/api/documents/doc1/revisions")).body;
    expect(revs[0]).toMatchObject({ kind: "publish", version: d.version });
    const job = (await h.call("GET", "/api/publish/pub_first_1")).body;
    expect(job).toMatchObject({ status: "recorded", commit: gh.head(), revisionId: revs[0].id });
    // Within the Workers Free subrequest budget on every call.
    expect(sub.max).toBeLessThanOrEqual(12);
  });

  it("then shows published with unpublished changes, and an update writes only what changed", async () => {
    const a = testImage([640, 1024]);
    await upload(a, "x");
    const src = NOTE("Update me", `Text.\n\n${figure(a, "Ledge")}`);
    await createDoc("doc1", "update-me", src);
    expect((await publish("doc1", "pub_u1")).status).toBe(200);
    const v = await version("doc1");
    await save("doc1", src.replace("Text.", "Text, revised."), v);
    expect((await h.call("GET", "/api/documents/doc1")).body.status).toBe("changed");
    const lib = (await h.call("GET", "/api/documents?status=changed")).body;
    expect(lib.map((d: { id: string }) => d.id)).toEqual(["doc1"]);

    gh.log = [];
    const r = await publish("doc1", "pub_u2");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: "recorded", docStatus: "published" });
    expect(r.blobCalls).toBe(0); // the images are already in the repository: no blob uploads
    expect(gh.requests((q) => q.path.endsWith("/git/blobs"))).toHaveLength(0);
    expect(gh.changed()).toEqual([{ status: "M", path: "src/content/notes/update-me.md" }]);
    expect(gh.message()).toMatch(/^Update notes\/update-me: Update me/);
  });

  it("refuses documents the site would hide, and images without alt text; nothing is committed", async () => {
    await createDoc("doc1", "hidden", NOTE("Hidden", "Body.", "\ndraft: true"));
    const r = await call("POST", "/api/documents/doc1/publish/prepare", { publishId: "pub_h", baseVersion: 1 });
    expect(r.status).toBe(422);
    expect(r.body.message).toMatch(/draft: true/);
    const a = testImage([640]);
    await upload(a);
    await createDoc("doc2", "no-alt", NOTE("No alt", `:::figure\n![](/media/${a.id}/640.png)\n:::`));
    const r2 = await call("POST", "/api/documents/doc2/publish/prepare", { publishId: "pub_na", baseVersion: 1 });
    expect(r2.status).toBe(422);
    expect(r2.body.error).toBe("alt_missing");
    expect(gh.head()).toBe(initialHead);
    expect(gh.requests()).toHaveLength(0);
  });

  it("runs the studio's validation server-side: bad component attributes, removed HTML, unsafe links (SEC-02/03/04)", async () => {
    const PAGE = (body: string, extra = "") => `---\ntitle: "P"\ndescription: "A page"${extra}\n---\n\n${body}\n`;
    const PROJECT = (href: string) => `---\ntitle: "X"\ndescription: "x"\ncategory: "Software"\nstatus: "active"\nlinks:\n  - label: "Source"\n    href: "${href}"\n---\n\nBody.\n`;
    const cases: [string, string, string, RegExp][] = [
      ["notes", "bad-layout", NOTE("Bad", `:::figure{layout='"><img src=x onerror=alert(1)>'}\n![a](/x.png)\n:::`), /layout/],
      ["notes", "unknown-block", NOTE("Unknown", ":::evil\nx\n:::"), /Unsupported block/],
      ["notes", "raw-script", NOTE("Script", "<script>alert(1)</script>"), /HTML removed/],
      ["pages", "colophon-x", PAGE("<script>alert(document.domain)</script>"), /HTML removed/],
      ["pages", "styled", PAGE('<span class="swatch" style="background:url(/x)"></span>'), /HTML removed/],
      ["projects", "js-link", PROJECT("javascript:alert(document.domain)"), /links\[0\]\.href/],
      ["projects", "proto-rel", PROJECT("//evil.example/x"), /links\[0\]\.href/],
      ["projects", "data-link", PROJECT("data:text/html,x"), /links\[0\]\.href/],
      ["pages", "media", PAGE("Body."), /reserved/],
      ["pages", "home-js", PAGE("Body.", `\nhero:\n  annotation: "a"\n  headline: ["a", "b", "c"]\n  intro: "i"\n  link:\n    label: "x"\n    href: " JavaScript:alert(1)"`), /hero\..*href/],
    ];
    for (const [i, [collection, slug, source, msg]] of cases.entries()) {
      await createDoc(`gate${i}`, slug, source, collection);
      const r = await call("POST", `/api/documents/gate${i}/publish/prepare`, { publishId: `pub_g${i}`, baseVersion: 1, kind: "publish" });
      expect(r.status, `${slug}: ${JSON.stringify(r.body)}`).toBe(422);
      expect(r.body.error).toBe("not_publishable");
      expect(r.body.message, slug).toMatch(msg);
    }
    // The colophon's swatches are allowed on pages, and safe links on projects.
    await createDoc("ok1", "colophon", PAGE('| <span class="swatch" style="background:#F1EFE6"></span> | Limestone |\n|---|---|'), "pages");
    expect((await call("POST", "/api/documents/ok1/publish/prepare", { publishId: "pub_ok1", baseVersion: 1, kind: "publish" })).status).toBe(200);
    await createDoc("ok2", "safe-links", PROJECT("https://github.com/example/x"), "projects");
    expect((await call("POST", "/api/documents/ok2/publish/prepare", { publishId: "pub_ok2", baseVersion: 1, kind: "publish" })).status).toBe(200);
    expect(gh.head()).toBe(initialHead);
  });

  it("refuses a stale review (the document changed after it was planned)", async () => {
    await createDoc("doc1", "stale", NOTE("Stale", "One."));
    await save("doc1", NOTE("Stale", "Two."), 1);
    const r = await call("POST", "/api/documents/doc1/publish/prepare", { publishId: "pub_s", baseVersion: 1 });
    expect(r.status).toBe(409);
    expect(gh.head()).toBe(initialHead);
  });
});

describe("draft safety", () => {
  it("commits nothing from other drafts: no text, no media, no originals", async () => {
    const pubImg = testImage([640], { seed: 11 });
    const draftImg = testImage([640], { seed: 99 });
    await upload(pubImg, "public");
    await upload(draftImg, "private");
    const SECRET = "SECRET-DRAFT-7f3a9c";
    await createDoc("draft1", "private-thoughts", NOTE("Private thoughts", `${SECRET} is not for the site.\n\n${figure(draftImg, "Private")}`));
    await createDoc("draft2", "another", NOTE("Another", `Also ${SECRET}.`));
    await createDoc("doc1", "public-note", NOTE("Public note", `Hello.\n\n${figure(pubImg, "Public")}`));
    const r = await publish("doc1", "pub_safe");
    expect(r.status).toBe(200);

    const commitBytes = gh.introducedBytes();
    expect(commitBytes.includes(SECRET)).toBe(false);
    expect(commitBytes.includes("Private thoughts")).toBe(false);
    expect(commitBytes.includes(draftImg.id)).toBe(false);
    expect(commitBytes.includes(Buffer.from(draftImg.files[0].bytes))).toBe(false);
    // Originals (which keep their EXIF) never leave R2.
    expect(commitBytes.includes(Buffer.from(pubImg.original))).toBe(false);
    expect(commitBytes.includes(Buffer.from(draftImg.original))).toBe(false);
    // And across the whole repository, not just this commit:
    const everything = Buffer.concat([...gh.tree().entries()].flatMap(([p, b]) => [Buffer.from(p), b]));
    expect(everything.includes(SECRET)).toBe(false);
    expect([...gh.tree().keys()].filter((p) => p.includes("orig"))).toEqual([]);
    expect([...gh.tree().keys()].filter((p) => p.startsWith("public/media/")).every((p) => p.includes(pubImg.id))).toBe(true);
    // Drafts that were never published are never written.
    expect([...gh.tree().keys()]).not.toContain("src/content/notes/private-thoughts.md");
    expect([...gh.tree().keys()]).not.toContain("src/content/notes/another.md");
    // Every blob uploaded to GitHub belongs to this document.
    for (const q of gh.requests((x) => x.path.endsWith("/git/blobs"))) expect(Buffer.from(q.body.content, "base64").equals(Buffer.from(pubImg.files[0].bytes))).toBe(true);
  });
});

describe("concurrency: the branch moves", () => {
  it("rebases onto a commit pushed mid-publish, keeping both, with one studio commit", async () => {
    await createDoc("doc1", "rebased", NOTE("Rebased", "Body."));
    let pushed = "";
    gh.hooks.after = (q) => {
      // After the studio created its commit but before it moves the branch, Alan pushes code.
      if (q.method === "POST" && q.path.endsWith("/git/commits") && !pushed) pushed = gh.pushFiles({ "src/components/New.astro": "<p>new</p>\n" }, "Alan: add component");
    };
    const r = await publish("doc1", "pub_rebase");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(gh.parents()).toEqual([pushed]); // on top of Alan's commit, not over it
    const tree = gh.tree();
    expect(text(tree.get("src/components/New.astro"))).toBe("<p>new</p>\n");
    expect(tree.has("src/content/notes/rebased.md")).toBe(true);
    expect(trailerCount()).toBe(1);
    expect(gh.requests((q) => q.method === "PATCH")).toHaveLength(2); // first refused (not fast-forward), then accepted
    expect(gh.requests((q) => q.method === "PATCH" && q.body.force !== false)).toHaveLength(0); // never forced
  });

  it("refuses to overwrite a file someone changed in git; the repository is unchanged", async () => {
    await createDoc("doc1", "edited-in-git", NOTE("Edited", "Studio text."));
    expect((await publish("doc1", "pub_e1")).status).toBe(200);
    const alan = gh.pushFiles({ "src/content/notes/edited-in-git.md": "---\ntitle: Edited\n---\n\nAlan fixed a typo in git.\n" }, "Alan: fix typo");
    await save("doc1", NOTE("Edited", "Studio text, edited."), await version("doc1"));
    const r = await publish("doc1", "pub_e2");
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("repo_conflict");
    expect(r.body.message).toMatch(/changed in the repository/);
    expect(gh.head()).toBe(alan);
    expect((await h.call("GET", "/api/documents/doc1")).body.status).toBe("changed");
  });

  it("refuses to publish over a file the studio did not write", async () => {
    gh.pushFiles({ "src/content/notes/taken.md": "hand-written\n" });
    const head = gh.head();
    await createDoc("doc1", "taken", NOTE("Taken", "Mine."));
    const r = await publish("doc1", "pub_t");
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/already exists/);
    expect(gh.head()).toBe(head);
  });

  it("gives up cleanly when the branch never stops moving", async () => {
    await createDoc("doc1", "busy", NOTE("Busy", "Body."));
    let n = 0;
    gh.hooks.after = (q) => {
      if (q.method === "POST" && q.path.endsWith("/git/commits")) gh.pushFiles({ [`busy-${n++}.txt`]: "x" });
    };
    const r = await publish("doc1", "pub_busy");
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("branch_moving");
    expect(gh.tree().has("src/content/notes/busy.md")).toBe(false);
    expect(trailerCount()).toBe(0);
    expect(sub.max).toBeLessThan(50);
  });
});

describe("idempotency: lost responses", () => {
  it("a retried commit after the ref update's answer was lost does not commit twice", async () => {
    await createDoc("doc1", "lost", NOTE("Lost", "Body."));
    let dropped = false;
    gh.hooks.after = (q) => {
      if (q.method === "PATCH" && !dropped) {
        dropped = true;
        return "drop"; // applied on the server, but the Worker never hears back
      }
    };
    const first = await publish("doc1", "pub_lost");
    expect(first.status).toBe(502);
    const landed = gh.head();
    expect(gh.message()).toContain(`${TRAILER}: pub_lost`);
    expect((await h.call("GET", "/api/documents/doc1")).body.status).toBe("draft"); // not recorded yet

    const again = await call("POST", "/api/publish/pub_lost/commit");
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.commit).toBe(landed);
    expect(gh.head()).toBe(landed);
    expect(trailerCount()).toBe(1);
    expect((await h.call("GET", "/api/documents/doc1")).body.status).toBe("published");
    // And once recorded, further retries are answered from D1 without touching GitHub.
    gh.log = [];
    const third = await call("POST", "/api/publish/pub_lost/commit");
    expect(third.body.commit).toBe(landed);
    expect(gh.requests()).toHaveLength(0);
  });

  it("finds its commit even when someone pushed on top before the retry", async () => {
    await createDoc("doc1", "lost2", NOTE("Lost two", "Body."));
    let dropped = false;
    gh.hooks.after = (q) => {
      if (q.method === "PATCH" && !dropped) {
        dropped = true;
        return "drop";
      }
    };
    expect((await publish("doc1", "pub_lost2")).status).toBe(502);
    const ours = gh.head()!;
    gh.hooks = {};
    gh.pushFiles({ "later.txt": "later\n" }, "Alan: later commit");
    const again = await call("POST", "/api/publish/pub_lost2/commit");
    expect(again.status).toBe(200);
    expect(again.body.commit).toBe(ours);
    expect(trailerCount()).toBe(1);
  });

  it("a retried prepare returns the same frozen plan", async () => {
    await createDoc("doc1", "prep", NOTE("Prep", "Body."));
    const a = await call("POST", "/api/documents/doc1/publish/prepare", { publishId: "pub_p", baseVersion: 1 });
    const b = await call("POST", "/api/documents/doc1/publish/prepare", { publishId: "pub_p", baseVersion: 1 });
    expect(b.body).toEqual(a.body);
    expect(await h.db.prepare("SELECT count(*) AS n FROM publish_jobs").first<{ n: number }>()).toEqual({ n: 1 });
  });
});

describe("atomicity: failures midway leave the repository unchanged", () => {
  for (const step of ["/git/trees", "/git/commits", "/git/blobs"] as const) {
    it(`GitHub fails at ${step}`, async () => {
      const a = testImage([640, 1024]);
      await upload(a, "x");
      await createDoc("doc1", "midway", NOTE("Midway", `Body.\n\n${figure(a, "Img")}`));
      let failed = 0;
      gh.hooks.before = (q) => {
        if (q.method === "POST" && q.path.endsWith(step) && failed++ === (step === "/git/blobs" ? 1 : 0)) return { status: 500, body: { message: "Server Error" } };
      };
      const before = gh.tree();
      const r = await publish("doc1", "pub_mid");
      expect(r.status).toBe(502);
      expect(r.body.message).toMatch(/Nothing was published/);
      expect(gh.head()).toBe(initialHead);
      expect([...gh.tree().keys()]).toEqual([...before.keys()]);
      expect((await h.call("GET", "/api/documents/doc1")).body.status).toBe("draft");
      // The same publish id then completes normally.
      gh.hooks = {};
      const job = (await h.call("GET", "/api/publish/pub_mid")).body;
      let remaining = job.blobs.remaining;
      while (remaining > 0) remaining = (await call("POST", "/api/publish/pub_mid/blobs")).body.blobs.remaining;
      const ok = await call("POST", "/api/publish/pub_mid/commit");
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(gh.commitCount()).toBe(2);
    });
  }

  it("a bad token fails before anything is written", async () => {
    await createDoc("doc1", "token", NOTE("Token", "Body."));
    const v = await version("doc1");
    const bad = await harness({}, { GITHUB_TOKEN: "wrong-token", GITHUB_REPO: `${gh.owner}/${gh.repo}`, GITHUB_API_URL: gh.url });
    try {
      // Same database content is not shared between harnesses: create the document there too.
      await bad.call("POST", "/api/documents", { id: "doc1", collection: "notes", slug: "token", source: NOTE("Token", "Body.") });
      expect((await bad.call("POST", "/api/documents/doc1/publish/prepare", { publishId: "pub_tok", baseVersion: 1 })).status).toBe(200);
      const r = await bad.call("POST", "/api/publish/pub_tok/commit");
      expect(r.status).toBe(502);
      expect(r.body.error).toBe("github_auth");
      expect(r.body.message).not.toContain("wrong-token");
    } finally {
      await bad.dispose();
    }
    expect(gh.head()).toBe(initialHead);
    expect(v).toBe(1);
  });

  it("never follows a redirect with the token (a moved repository fails clearly)", async () => {
    await createDoc("doc1", "moved", NOTE("Moved", "Body."));
    gh.hooks.before = (q) => (q.method === "GET" && q.path.includes("/git/ref") ? { status: 301, body: { message: "Moved Permanently", url: "https://api.github.com/repositories/1" } } : undefined);
    const r = await publish("doc1", "pub_moved");
    expect(r.status).toBe(502);
    expect(r.body.message).toMatch(/redirect/);
    expect(gh.head()).toBe(initialHead);
  });

  it("without a token, publishing says it is not set up", async () => {
    const none = await harness();
    try {
      await none.call("POST", "/api/documents", { id: "doc1", collection: "notes", slug: "x", source: NOTE("X", "Body.") });
      const r = await none.call("POST", "/api/documents/doc1/publish/prepare", { publishId: "pub_none", baseVersion: 1 });
      expect(r.status).toBe(503);
      expect(r.body.error).toBe("publishing_not_configured");
    } finally {
      await none.dispose();
    }
  });
});

describe("a large image set stays within the Workers Free limits", () => {
  it("batches 64 image blobs across calls, each under 50 subrequests and the byte cap", async () => {
    const imgs = Array.from({ length: 16 }, (_, i) => testImage([640, 1024, 1600, 2400], { noise: true, height: 24, seed: i + 1 }));
    for (const img of imgs) await upload(img, "photo");
    const body = `:::gallery\n${imgs.map((img, i) => `![Photo ${i + 1}](/media/${img.id}/1600.png)`).join("\n")}\n:::`;
    await createDoc("doc1", "big-gallery", NOTE("Big gallery", body));
    const perCall: number[] = [];
    const v = await version("doc1");
    const p = await call("POST", "/api/documents/doc1/publish/prepare", { publishId: "pub_big", baseVersion: v });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.blobs.total).toBe(64);
    let remaining = 64;
    while (remaining > 0) {
      const b = await call("POST", "/api/publish/pub_big/blobs");
      expect(b.status, JSON.stringify(b.body)).toBe(200);
      perCall.push(b.subrequests);
      remaining = b.body.blobs.remaining;
    }
    const c = await call("POST", "/api/publish/pub_big/commit");
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(perCall.length).toBeGreaterThan(1);
    for (const n of perCall) expect(n).toBeLessThanOrEqual(BLOB_BATCH);
    expect(c.subrequests).toBeLessThanOrEqual(10);
    expect(sub.max).toBeLessThan(50);
    expect(gh.changed()).toHaveLength(1 + 16 * 5); // note + 4 derivatives and a manifest per image
    expect(gh.commitCount()).toBe(2);
  }, 60_000);
});

describe("slug rename and unpublish", () => {
  it("moves the file, records a redirect, and keeps one commit", async () => {
    await createDoc("doc1", "old-name", NOTE("Renamed", "Body."));
    expect((await publish("doc1", "pub_r1")).status).toBe(200);
    await save("doc1", NOTE("Renamed", "Body."), await version("doc1"), { slug: "new-name", checkpoint: true });
    const r = await publish("doc1", "pub_r2");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.url).toBe("https://alanjones.dev/notes/new-name/");
    expect(gh.changed().map((c) => `${c.status} ${c.path}`).sort()).toEqual(["A src/content/notes/new-name.md", "A src/data/redirects.json", "D src/content/notes/old-name.md"]);
    expect(JSON.parse(text(gh.tree().get("src/data/redirects.json"))!)).toEqual({ "/notes/old-name": "/notes/new-name/" });

    // Renaming again rewrites the old redirect to the final address (no chains)...
    await save("doc1", NOTE("Renamed", "Body."), await version("doc1"), { slug: "third-name", checkpoint: true });
    expect((await publish("doc1", "pub_r3")).status).toBe(200);
    expect(JSON.parse(text(gh.tree().get("src/data/redirects.json"))!)).toEqual({ "/notes/new-name": "/notes/third-name/", "/notes/old-name": "/notes/third-name/" });
    // ...and publishing a page at an address that redirected removes that redirect.
    await createDoc("doc2", "old-name", NOTE("Old name reused", "Body."));
    expect((await publish("doc2", "pub_r4")).status).toBe(200);
    expect(JSON.parse(text(gh.tree().get("src/data/redirects.json"))!)).toEqual({ "/notes/new-name": "/notes/third-name/" });
  });

  it("unpublish removes the file and media no other published page uses", async () => {
    const shared = testImage([640], { seed: 3 });
    const own = testImage([640], { seed: 4 });
    await upload(shared, "s");
    await upload(own, "o");
    await createDoc("doc1", "going", NOTE("Going", `${figure(shared, "Shared")}\n\n${figure(own, "Own")}`));
    await createDoc("doc2", "staying", NOTE("Staying", figure(shared, "Shared")));
    expect((await publish("doc1", "pub_g1")).status).toBe(200);
    expect((await publish("doc2", "pub_s1")).status).toBe(200);
    const r = await publish("doc1", "pub_g2", "unpublish");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.docStatus).toBe("draft");
    expect(gh.changed().map((c) => `${c.status} ${c.path}`).sort()).toEqual(["D public/media/" + own.id + "/640.png", "D public/media/" + own.id + "/media.json", "D src/content/notes/going.md"].sort());
    expect(gh.tree().has(`public/media/${shared.id}/640.png`)).toBe(true);
    expect(gh.message()).toMatch(/^Unpublish notes\/going/);
    // The media library now lets the unpublished image be deleted, but not the shared one.
    expect((await h.call("DELETE", `/api/media/${shared.id}`)).status).toBe(409);
  });

  it("an imported note (already in the repository) can be updated in place", async () => {
    // As the seed script does: the repository file imported as the published copy.
    const c = await h.call("POST", "/api/documents", { id: "imp", collection: "notes", slug: "existing", source: EXISTING });
    expect(c.status).toBe(201);
    await h.db.prepare("UPDATE documents SET published_revision_id = head_revision_id, published_hash = content_hash, published_path = 'src/content/notes/existing.md' WHERE id = 'imp'").run();
    await save("imp", EXISTING.replace("Published long ago.", "Published long ago, revised."), await version("imp"));
    const r = await publish("imp", "pub_imp");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(gh.changed()).toEqual([{ status: "M", path: "src/content/notes/existing.md" }]);
  });
});
