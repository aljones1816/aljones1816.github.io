/**
 * Worker API against a real local D1. Covers create/list/get, optimistic concurrency and 409
 * payloads, idempotent retries, coalescing and thinning invariants, restore, publish and export.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "./harness.ts";
import { COALESCE_MS, THIN_AFTER_MS } from "../src/store.ts";

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(async () => {
  await h?.dispose();
});
beforeEach(async () => {
  await h.reset();
  h.clock.now = Date.parse("2026-12-14T12:00:00.000Z");
});

const SRC = (t: string, body = "Body text.") => `---\ntitle: "${t}"\ndescription: "About ${t}"\ndate: 2026-12-14\ntags: ["a", "b"]\n---\n\n${body}\n`;

async function create(id = "doc1", extra: Record<string, unknown> = {}) {
  const r = await h.call("POST", "/api/documents", { id, collection: "notes", ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
async function save(id: string, source: string, baseVersion: number, extra: Record<string, unknown> = {}) {
  return h.call("PUT", `/api/documents/${id}/draft`, { source, baseVersion, ...extra });
}
async function revs(id = "doc1") {
  const r = await h.call("GET", `/api/documents/${id}/revisions`);
  expect(r.status).toBe(200);
  return r.body as { id: string; version: number; kind: string; reason: string; note?: string; hash: string }[];
}
async function rowCount(table: string) {
  return (await h.db.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
}

describe("create, get, list", () => {
  it("creates a blank draft at version 1 with a create revision", async () => {
    const d = await create();
    expect(d).toMatchObject({ id: "doc1", collection: "notes", slug: "untitled", version: 1, status: "draft", publishedSource: null });
    expect(d.source).toMatch(/^---\ntitle: ""/);
    const r = await revs();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ version: 1, kind: "create", reason: "created" });
  });

  it("is idempotent on the client id and numbers untitled slugs", async () => {
    const a = await create("doc1");
    const again = await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    expect(again.status).toBe(201);
    expect(again.body.version).toBe(a.version);
    expect(await rowCount("documents")).toBe(1);
    const b = await create("doc2");
    expect(b.slug).toBe("untitled-2");
    const clash = await h.call("POST", "/api/documents", { id: "doc1", collection: "pages" });
    expect(clash.status).toBe(409);
    const taken = await h.call("POST", "/api/documents", { id: "doc3", collection: "notes", slug: "untitled" });
    expect(taken.status).toBe(422);
    expect(taken.body.error).toBe("slug_taken");
  });

  it("lists summaries without sources, with filters, search and sort", async () => {
    await create("a", { slug: "alpha", source: SRC("Alpha", "Contours and water.") });
    await create("b", { slug: "beta", source: SRC("Beta", "Retries made safe.") });
    h.clock.now += 1000;
    await save("a", SRC("Alpha", "Contours and lakes."), 1);
    const all = await h.call("GET", "/api/documents");
    expect(all.body.map((d: { id: string }) => d.id)).toEqual(["a", "b"]);
    expect("source" in all.body[0]).toBe(false);
    expect(all.body[0]).toMatchObject({ title: "Alpha", description: "About Alpha", tags: ["a", "b"], status: "draft" });
    expect((await h.call("GET", "/api/documents?search=retries%20SAFE")).body.map((d: { id: string }) => d.id)).toEqual(["b"]);
    expect((await h.call("GET", "/api/documents?search=nothing-here")).body).toEqual([]);
    expect((await h.call("GET", "/api/documents?sort=title")).body.map((d: { id: string }) => d.id)).toEqual(["a", "b"]);
    expect((await h.call("GET", "/api/documents?collection=pages")).body).toEqual([]);
    expect((await h.call("GET", "/api/documents?status=published")).body).toEqual([]);
    expect((await h.call("GET", "/api/documents?status=bogus")).status).toBe(400);
  });

  it("404s an unknown document", async () => {
    expect((await h.call("GET", "/api/documents/nope")).status).toBe(404);
    expect((await save("nope", "x", 1)).status).toBe(404);
  });
});

describe("saving", () => {
  it("bumps the version, records a snapshot and derives metadata", async () => {
    await create();
    const r = await save("doc1", SRC("Hello"), 1, { saveId: "s1", clientId: "tabA" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: 2, status: "draft" });
    const d = (await h.call("GET", "/api/documents/doc1")).body;
    expect(d).toMatchObject({ version: 2, title: "Hello", source: SRC("Hello"), headSaveId: "s1" });
    expect(d.words).toBe(2);
    const r2 = await revs();
    expect(r2.map((x) => [x.version, x.kind])).toEqual([
      [2, "autosave"],
      [1, "create"],
    ]);
  });

  it("refuses a stale base version with 409 and the server's current copy, writing nothing", async () => {
    await create();
    await save("doc1", "newer text", 1, { clientId: "tabA" });
    const before = await rowCount("revisions");
    const r = await save("doc1", "stale text", 1, { clientId: "tabB", saveId: "sB" });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("conflict");
    expect(r.body.current).toMatchObject({ version: 2, source: "newer text" });
    expect(typeof r.body.current.savedAt).toBe("string");
    expect(await rowCount("revisions")).toBe(before);
    expect((await h.call("GET", "/api/documents/doc1")).body.source).toBe("newer text");
  });

  it("refuses a base version from the future too", async () => {
    await create();
    expect((await save("doc1", "x", 7)).status).toBe(409);
  });

  it("answers a retried save (lost response) with the same result, no duplicate and no false conflict", async () => {
    await create();
    const first = await save("doc1", "text v2", 1, { saveId: "save-1", clientId: "tabA" });
    expect(first.status).toBe(200);
    const n = await rowCount("revisions");
    const retry = await save("doc1", "text v2", 1, { saveId: "save-1", clientId: "tabA" });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ version: first.body.version, savedAt: first.body.savedAt, replayed: true });
    expect(await rowCount("revisions")).toBe(n);
    // The retry must not have bumped anything: the next save is on version 2.
    expect((await save("doc1", "text v3", 2, { saveId: "save-2", clientId: "tabA" })).body.version).toBe(3);
  });

  it("rejects a reused save id with different content", async () => {
    await create();
    await save("doc1", "one", 1, { saveId: "save-1" });
    const r = await save("doc1", "two", 1, { saveId: "save-1" });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe("save_id_reused");
  });

  it("a retry that arrives after another tab's save is a real conflict", async () => {
    await create();
    await save("doc1", "mine", 1, { saveId: "A1", clientId: "tabA" });
    await save("doc1", "theirs", 2, { saveId: "B1", clientId: "tabB" });
    const r = await save("doc1", "mine", 1, { saveId: "A1", clientId: "tabA" });
    expect(r.status).toBe(409);
    expect(r.body.current.source).toBe("theirs");
  });

  it("lets exactly one of two concurrent saves on the same base win", async () => {
    await create();
    const [a, b] = await Promise.all([save("doc1", "from A", 1, { clientId: "tabA", saveId: "a" }), save("doc1", "from B", 1, { clientId: "tabB", saveId: "b" })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? "from A" : "from B";
    const d = (await h.call("GET", "/api/documents/doc1")).body;
    expect(d).toMatchObject({ version: 2, source: winner });
    expect((await revs()).filter((r) => r.version === 2)).toHaveLength(1);
  });

  it("treats an identical autosave as a no-op without writing", async () => {
    await create();
    await save("doc1", "same", 1);
    const n = await rowCount("revisions");
    const r = await save("doc1", "same", 2);
    expect(r.body).toMatchObject({ version: 2, unchanged: true });
    expect(await rowCount("revisions")).toBe(n);
  });

  it("renames with the slug field and refuses a taken slug", async () => {
    await create("doc1");
    await create("doc2", { slug: "taken" });
    const ok = await save("doc1", "x", 1, { slug: "fresh-name" });
    expect(ok.status).toBe(200);
    expect((await h.call("GET", "/api/documents/doc1")).body.slug).toBe("fresh-name");
    const bad = await save("doc1", "y", 2, { slug: "taken" });
    expect(bad.status).toBe(422);
    expect((await h.call("GET", "/api/documents/doc1")).body).toMatchObject({ version: 2, source: "x" });
  });

  it("keeps a named checkpoint even with identical content", async () => {
    await create();
    await save("doc1", "draft", 1, { clientId: "tabA" });
    const r = await save("doc1", "draft", 2, { clientId: "tabA", checkpoint: true, name: "  Before the  rewrite " });
    expect(r.body.version).toBe(3);
    const list = await revs();
    expect(list[0]).toMatchObject({ kind: "checkpoint", note: "Before the rewrite", version: 3 });
  });
});

describe("coalescing and retention", () => {
  it("keeps one autosave per ten-minute window per tab, holding the window's last text", async () => {
    await create();
    let v = 1;
    for (let i = 0; i < 20; i++) {
      h.clock.now += 20_000; // a save every 20 s for ~6.7 min
      v = (await save("doc1", `text ${i}`, v, { clientId: "tabA", saveId: `s${i}` })).body.version;
    }
    let list = await revs();
    expect(list.map((r) => r.kind)).toEqual(["autosave", "create"]);
    expect(list[0].version).toBe(21);
    h.clock.now += COALESCE_MS; // next window
    v = (await save("doc1", "next window", v, { clientId: "tabA" })).body.version;
    list = await revs();
    expect(list.map((r) => r.version)).toEqual([22, 21, 1]);
    const old = (await h.call("GET", `/api/documents/doc1/revisions/${list[1].id}`)).body;
    expect(old.source).toBe("text 19");
  });

  it("never coalesces across tabs: conflict → keep mine leaves both versions in history", async () => {
    await create();
    await save("doc1", "start", 1, { clientId: "tabA" }); // v2
    h.clock.now += 1000;
    await save("doc1", "tab A's edit", 2, { clientId: "tabA" }); // v3 (coalesced with v2)
    h.clock.now += 1000;
    const c = await save("doc1", "tab B's edit", 2, { clientId: "tabB" });
    expect(c.status).toBe(409);
    // Keep mine: save B's text on top of the server's version.
    const k = await save("doc1", "tab B's edit", c.body.current.version, { clientId: "tabB" });
    expect(k.status).toBe(200);
    const list = await revs();
    const sources = await Promise.all(list.map(async (r) => (await h.call("GET", `/api/documents/doc1/revisions/${r.id}`)).body.source));
    expect(sources).toContain("tab A's edit");
    expect(sources).toContain("tab B's edit");
  });

  it("never deletes checkpoints, restores or publishes, and starts a new window after them", async () => {
    await create();
    await save("doc1", "a", 1, { clientId: "t" });
    await save("doc1", "b", 2, { clientId: "t", checkpoint: true, name: "named" });
    await save("doc1", "c", 3, { clientId: "t" });
    await h.call("POST", "/api/documents/doc1/publish", { baseVersion: 4 });
    await save("doc1", "d", 5, { clientId: "t" });
    await save("doc1", "e", 6, { clientId: "t" });
    const kinds = (await revs()).map((r) => `${r.version}:${r.kind}`);
    expect(kinds).toEqual(["7:autosave", "5:publish", "4:autosave", "3:checkpoint", "2:autosave", "1:create"]);
  });

  it("thins autosaves older than a week to the last one per day, keeping everything else", async () => {
    await create();
    const start = h.clock.now;
    let v = 1;
    // Three days of writing, a new window each hour, 4 hours a day.
    for (let day = 0; day < 3; day++) {
      for (let hr = 0; hr < 4; hr++) {
        h.clock.now = start + day * 86_400_000 + hr * 3_600_000;
        v = (await save("doc1", `day ${day} hour ${hr}`, v, { clientId: "t", checkpoint: day === 1 && hr === 1 })).body.version;
      }
    }
    expect((await revs()).length).toBe(13);
    h.clock.now = start + 3 * 86_400_000 + THIN_AFTER_MS;
    v = (await save("doc1", "much later", v, { clientId: "t" })).body.version;
    const list = await revs();
    const kept = await Promise.all(list.map(async (r) => `${r.kind}:${(await h.call("GET", `/api/documents/doc1/revisions/${r.id}`)).body.source}`));
    expect(kept).toEqual([
      "autosave:much later",
      "autosave:day 2 hour 3",
      "autosave:day 1 hour 3",
      "checkpoint:day 1 hour 1",
      "autosave:day 0 hour 3",
      expect.stringMatching(/^create:/),
    ]);
  });

  it("holds every invariant over a long random session", async () => {
    await create();
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const protectedIds = new Set<string>();
    const sourcesSeen = new Map<string, string>(); // revision id → source when first seen
    let v = 1;
    let lastAck = "";
    for (let i = 0; i < 120; i++) {
      h.clock.now += Math.floor(rnd() * 5 * 60_000);
      const tab = rnd() < 0.8 ? "tabA" : "tabB";
      const roll = rnd();
      if (roll < 0.08) {
        const r = await h.call("POST", "/api/documents/doc1/publish", { baseVersion: v });
        v = r.body.version;
      } else if (roll < 0.14) {
        const list = await revs();
        const pick = list[Math.floor(rnd() * list.length)];
        const r = await h.call("POST", `/api/documents/doc1/revisions/${pick.id}/restore`, { baseVersion: v, clientId: tab });
        expect(r.status).toBe(200);
        v = r.body.version;
        lastAck = r.body.source;
      } else {
        const text = `edit ${i} by ${tab}`;
        const r = await save("doc1", text, v, { clientId: tab, saveId: `s${i}`, checkpoint: roll > 0.94 });
        expect(r.status).toBe(200);
        v = r.body.version;
        lastAck = text;
      }
      for (const r of await revs()) {
        if (r.kind !== "autosave") protectedIds.add(r.id);
        if (!sourcesSeen.has(r.id)) sourcesSeen.set(r.id, (await h.call("GET", `/api/documents/doc1/revisions/${r.id}`)).body.source);
      }
    }
    const doc = (await h.call("GET", "/api/documents/doc1")).body;
    const list = await revs();
    const ids = new Set(list.map((r) => r.id));
    // Nothing that is not an autosave was ever deleted.
    for (const id of protectedIds) expect(ids.has(id), id).toBe(true);
    // The head exists, is the newest, and equals the working draft.
    expect(list[0].version).toBe(doc.version);
    expect((await h.call("GET", `/api/documents/doc1/revisions/${list[0].id}`)).body.source).toBe(doc.source);
    expect(doc.source).toBe(lastAck);
    // Versions strictly decrease down the list; revisions are immutable.
    for (let i = 1; i < list.length; i++) expect(list[i].version).toBeLessThan(list[i - 1].version);
    for (const r of list) expect((await h.call("GET", `/api/documents/doc1/revisions/${r.id}`)).body.source).toBe(sourcesSeen.get(r.id));
    // The published revision exists.
    const pub = await h.db.prepare("SELECT published_revision_id AS p FROM documents WHERE id = 'doc1'").first<{ p: string | null }>();
    if (pub?.p) expect(ids.has(pub.p)).toBe(true);
  });
});

describe("restore and publish", () => {
  it("restores as a new revision and leaves later history intact", async () => {
    await create();
    await save("doc1", "first", 1, { clientId: "t", checkpoint: true });
    await save("doc1", "second", 2, { clientId: "t", checkpoint: true });
    await save("doc1", "third", 3, { clientId: "t" });
    const before = await revs();
    const target = before.find((r) => r.version === 2)!;
    const r = await h.call("POST", `/api/documents/doc1/revisions/${target.id}/restore`, { baseVersion: 4, clientId: "t" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: 5, source: "first" });
    const after = await revs();
    expect(after[0]).toMatchObject({ version: 5, kind: "restore", reason: "restored", note: "Restored from version 2" });
    expect(after.slice(1).map((x) => x.id)).toEqual(before.map((x) => x.id));
  });

  it("refuses a restore on a stale base", async () => {
    await create();
    await save("doc1", "x", 1);
    const [r1] = await revs();
    const r = await h.call("POST", `/api/documents/doc1/revisions/${r1.id}/restore`, { baseVersion: 1 });
    expect(r.status).toBe(409);
    expect((await h.call("POST", "/api/documents/doc1/revisions/rev_nope/restore", { baseVersion: 2 })).status).toBe(404);
  });

  it("publishes an immutable snapshot; later edits make the document 'changed'", async () => {
    await create();
    await save("doc1", SRC("Pub", "Public text."), 1);
    const p = await h.call("POST", "/api/documents/doc1/publish", { baseVersion: 2 });
    expect(p.status).toBe(200);
    let d = (await h.call("GET", "/api/documents/doc1")).body;
    expect(d).toMatchObject({ status: "published", version: 3, publishedSource: SRC("Pub", "Public text.") });
    await save("doc1", SRC("Pub", "Draft text."), 3);
    d = (await h.call("GET", "/api/documents/doc1")).body;
    expect(d).toMatchObject({ status: "changed", publishedSource: SRC("Pub", "Public text.") });
    expect((await h.call("POST", "/api/documents/doc1/publish", { baseVersion: 3 })).status).toBe(409);
  });
});

describe("export", () => {
  it("exports every document as JSON, with revisions on request", async () => {
    await create("a", { slug: "alpha", source: SRC("Alpha") });
    await save("a", SRC("Alpha", "Changed."), 1);
    const j = await h.call("GET", "/api/export");
    expect(j.status).toBe(200);
    expect(j.res.headers.get("Content-Disposition")).toMatch(/attachment/);
    expect(j.body.documents).toHaveLength(1);
    expect(j.body.documents[0]).toMatchObject({ slug: "alpha", source: SRC("Alpha", "Changed."), publishedSource: null });
    expect(j.body.revisions).toBeUndefined();
    const withRevs = await h.call("GET", "/api/export?revisions=1");
    expect(withRevs.body.revisions.map((r: { version: number }) => r.version)).toEqual([1, 2]);
    expect(withRevs.body.revisions[0].source).toBe(SRC("Alpha"));
  });

  it("exports a Markdown tar archive of drafts and published copies", async () => {
    await create("a", { slug: "alpha", source: SRC("Ålpha — ünïcode") });
    await h.call("POST", "/api/documents/a/publish", { baseVersion: 1 });
    const r = await h.call("GET", "/api/export?format=markdown");
    expect(r.res.headers.get("Content-Type")).toBe("application/x-tar");
    const buf = new Uint8Array(await r.res.arrayBuffer());
    const files = untar(buf);
    expect(Object.keys(files).sort()).toEqual(["survey-studio/drafts/notes/alpha.md", "survey-studio/manifest.json", "survey-studio/published/notes/alpha.md"]);
    expect(files["survey-studio/drafts/notes/alpha.md"]).toBe(SRC("Ålpha — ünïcode"));
    expect(JSON.parse(files["survey-studio/manifest.json"]).documents[0]).toMatchObject({ slug: "alpha", status: "published" });
    expect((await h.call("GET", "/api/export?format=zip")).status).toBe(400);
  });
});

describe("delete", () => {
  it("deletes an unpublished draft and its whole history, then answers 404", async () => {
    await create("doc1");
    await create("keep");
    await save("doc1", SRC("Gone"), 1, { checkpoint: true, name: "v" });
    const r = await h.call("DELETE", "/api/documents/doc1?version=2");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ deleted: true, id: "doc1", revisions: 2 });
    expect((await h.call("GET", "/api/documents/doc1")).status).toBe(404);
    expect(await rowCount("documents")).toBe(1);
    expect(await rowCount("revisions")).toBe(1); // the other document's create
    expect((await h.call("DELETE", "/api/documents/doc1?version=2")).status).toBe(404);
    // The slug is free again.
    expect((await h.call("POST", "/api/documents", { id: "doc9", collection: "notes", slug: "untitled" })).status).toBe(201);
  });

  it("refuses a stale version, a missing version and a published document, and deletes nothing", async () => {
    await create("doc1");
    await save("doc1", SRC("Newer"), 1);
    const stale = await h.call("DELETE", "/api/documents/doc1?version=1");
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("changed");
    expect((await h.call("DELETE", "/api/documents/doc1")).status).toBe(400);
    expect((await h.call("DELETE", "/api/documents/doc1?version=abc")).status).toBe(400);
    await h.call("POST", "/api/documents/doc1/publish", { baseVersion: 2 });
    const pub = await h.call("DELETE", "/api/documents/doc1?version=3");
    expect(pub.status).toBe(409);
    expect(pub.body.error).toBe("published");
    expect(await rowCount("documents")).toBe(1);
    // Once unpublished (as the pipeline records it), it can be deleted.
    await h.db.prepare("UPDATE documents SET published_revision_id = NULL, published_hash = NULL, published_at = NULL WHERE id = 'doc1'").run();
    expect((await h.call("DELETE", "/api/documents/doc1?version=3")).status).toBe(200);
    expect(await rowCount("revisions")).toBe(0);
  });

  it("waits for a recent publish attempt, and fails an abandoned one so it can never commit", async () => {
    await create("doc1");
    const at = (ms: number) => new Date(h.clock.now - ms).toISOString();
    const job = (id: string, updated: string) =>
      h.db.prepare("INSERT INTO publish_jobs (id, doc_id, kind, base_version, content_hash, snapshot, path, plan, status, created_at, updated_at) VALUES (?, 'doc1', 'publish', 1, '', '', 'src/content/notes/untitled.md', '{}', 'prepared', ?, ?)").bind(id, updated, updated).run();
    await job("pub_recent", at(60_000));
    const busy = await h.call("DELETE", "/api/documents/doc1?version=1");
    expect(busy.status).toBe(409);
    expect(busy.body.error).toBe("publishing");
    await h.db.prepare("UPDATE publish_jobs SET updated_at = ? WHERE id = 'pub_recent'").bind(at(60 * 60_000)).run();
    expect((await h.call("DELETE", "/api/documents/doc1?version=1")).status).toBe(200);
    const j = await h.db.prepare("SELECT status, error FROM publish_jobs WHERE id = 'pub_recent'").first<{ status: string; error: string }>();
    expect(j).toMatchObject({ status: "failed", error: "The document was deleted." });
  });
});

function untar(buf: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const dec = new TextDecoder();
  let off = 0;
  while (off + 512 <= buf.length) {
    const hdr = buf.subarray(off, off + 512);
    if (hdr.every((b) => b === 0)) break;
    const str = (a: number, l: number) => dec.decode(hdr.subarray(a, a + l)).replace(/\0.*$/s, "");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : hdr[i];
    expect(parseInt(str(148, 8), 8)).toBe(sum);
    const size = parseInt(str(124, 12), 8);
    const prefix = str(345, 155);
    const name = (prefix ? prefix + "/" : "") + str(0, 100);
    out[name] = dec.decode(buf.subarray(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}
