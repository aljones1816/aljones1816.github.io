/**
 * Phase C review: Worker + real local D1 (same harness as studio/worker/test). Tests named
 * "BUG:" fail on 6411f54 and demonstrate a finding in studio/docs/REVIEW_PHASE_C.md; tests named
 * "SOUND:" pass and record a property the reviewer verified independently.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { harness, type Harness } from "../worker/test/harness.ts";
import { THIN_AFTER_MS } from "../worker/src/store.ts";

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

const save = (id: string, source: string, baseVersion: number, extra: Record<string, unknown> = {}) => h.call("PUT", `/api/documents/${id}/draft`, { source, baseVersion, ...extra });
async function sources(id = "doc1") {
  const list = (await h.call("GET", `/api/documents/${id}/revisions`)).body as { id: string; kind: string }[];
  return Promise.all(list.map(async (r) => (await h.call("GET", `/api/documents/${id}/revisions/${r.id}`)).body.source as string));
}

describe("retention", () => {
  it("BUG: the other device's version kept 'in history' after a conflict is thinned away after 7 days", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    // Device A writes its paragraph and saves (autosave, client A).
    const a = await save("doc1", "A's paragraph, written on the laptop.", 1, { clientId: "devA", saveId: "a1" });
    expect(a.status).toBe(200);
    // Device B, still on v1, gets a 409 and chooses "Keep mine" (a checkpoint on top of A's version).
    h.clock.now += 60_000;
    const c = await save("doc1", "B's different text.", 1, { clientId: "devB", saveId: "b1" });
    expect(c.status).toBe(409);
    const k = await save("doc1", "B's different text.", c.body.current.version, { clientId: "devB", saveId: "b2", checkpoint: "checkpoint", name: "Kept after a conflict" });
    expect(k.status).toBe(200);
    // The UI promised: "Keeping them saves them on top, and the studio's version stays in history."
    expect(await sources()).toContain("A's paragraph, written on the laptop.");
    // B keeps writing the same day (new window: head is a checkpoint, so no coalescing).
    h.clock.now += 30 * 60_000;
    const b3 = await save("doc1", "B's different text, continued.", k.body.version, { clientId: "devB", saveId: "b3" });
    expect(b3.status).toBe(200);
    // A week later, any save that starts a new window runs the thinning DELETE.
    h.clock.now += THIN_AFTER_MS + 86_400_000;
    const later = await save("doc1", "Much later.", b3.body.version, { clientId: "devB", saveId: "b4" });
    expect(later.status).toBe(200);
    // A's text existed only in that autosave; it is the conflict's "other version". It is gone.
    expect(await sources()).toContain("A's paragraph, written on the laptop.");
  });
});

describe("export", () => {
  it("SOUND: the Markdown tar lists every draft and published file, including 80-char slugs (ustar prefix path)", async () => {
    const slug = "a".repeat(39) + "-" + "b".repeat(40); // 80 chars, the maximum
    expect((await h.call("POST", "/api/documents", { id: "w1", collection: "workbench", slug, source: "---\ntitle: \"Long\"\n---\n\nÜnïcödé body.\n" })).status).toBe(201);
    expect((await h.call("POST", "/api/documents/w1/publish", { baseVersion: 1 })).status).toBe(200);
    const r = await h.call("GET", "/api/export?format=markdown");
    const buf = Buffer.from(await r.res.arrayBuffer());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-tar-"));
    try {
      fs.writeFileSync(path.join(dir, "x.tar"), buf);
      execFileSync("tar", ["-xf", "x.tar"], { cwd: dir });
      const pub = fs.readFileSync(path.join(dir, `survey-studio/published/workbench/${slug}.md`), "utf8");
      const draft = fs.readFileSync(path.join(dir, `survey-studio/drafts/workbench/${slug}.md`), "utf8");
      expect(pub).toContain("Ünïcödé body.");
      expect(draft).toBe(pub);
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, "survey-studio/manifest.json"), "utf8"));
      expect(manifest.documents[0]).toMatchObject({ id: "w1", slug, status: "published" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BUG (minor): the JSON export cannot say which revision is published or is the head", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    await save("doc1", "v2", 1, { clientId: "t" });
    await h.call("POST", "/api/documents/doc1/publish", { baseVersion: 2 });
    const exp = (await h.call("GET", "/api/export?format=json&revisions=1")).body;
    // A re-import has to guess the public copy from publishedSource; ids are not exported.
    expect(exp.documents[0]).toHaveProperty("publishedRevisionId");
    expect(exp.documents[0]).toHaveProperty("headRevisionId");
  });
});

describe("atomicity", () => {
  it("SOUND: a D1 batch whose last statement fails rolls back the earlier UPDATE", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const before = await h.db.prepare("SELECT version, source FROM documents WHERE id = 'doc1'").first();
    await expect(
      h.db.batch([
        h.db.prepare("UPDATE documents SET version = version + 1, source = 'changed' WHERE id = 'doc1'"),
        h.db.prepare("INSERT INTO revisions (id) VALUES ('violates NOT NULL')"),
      ]),
    ).rejects.toThrow();
    expect(await h.db.prepare("SELECT version, source FROM documents WHERE id = 'doc1'").first()).toEqual(before);
  });

  it("SOUND: a save that loses the race after its read writes no revision and returns 409", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const [x, y, z] = await Promise.all([
      save("doc1", "x", 1, { clientId: "a", saveId: "x" }),
      save("doc1", "y", 1, { clientId: "b", saveId: "y" }),
      save("doc1", "z", 1, { clientId: "c", saveId: "z" }),
    ]);
    expect([x.status, y.status, z.status].sort()).toEqual([200, 409, 409]);
    const n = (await h.db.prepare("SELECT count(*) AS n FROM revisions").first<{ n: number }>())!.n;
    expect(n).toBe(2);
  });
});

describe("idempotency", () => {
  it("BUG (minor): a retried save whose first answer was lost becomes a 409 if the same text was published in between", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const s1 = await save("doc1", "my text", 1, { clientId: "tabA", saveId: "s1" }); // applied; pretend the answer was lost
    expect(s1.status).toBe(200);
    // Another tab publishes (publish clears last_save_id and bumps the version; the text is unchanged).
    expect((await h.call("POST", "/api/documents/doc1/publish", { baseVersion: s1.body.version, clientId: "tabB" })).status).toBe(200);
    const retry = await save("doc1", "my text", 1, { clientId: "tabA", saveId: "s1" });
    // The server already holds exactly this text; the client gets a conflict about its own words.
    expect(retry.status).not.toBe(409);
  });
});

describe("input edge cases", () => {
  it("BUG (minor): a lone UTF-16 surrogate is silently replaced with U+FFFD and acknowledged (client shows Saved for text the server does not hold)", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const text = "half an emoji: \ud83d end";
    const r = await save("doc1", text, 1, { clientId: "t", saveId: "s" });
    if (r.status !== 200) return; // refusing is fine
    const back = (await h.call("GET", "/api/documents/doc1")).body.source;
    expect(back).toBe(text);
  });

  it("SOUND: unknown fields, bad ids and SQL metacharacters are refused or bound, never 500", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    for (const q of ["search=%27%3B%20DROP%20TABLE%20documents%3B--", "sort=title%3BDROP", "collection=notes%27--", "status=draft%27"]) {
      const r = await h.call("GET", `/api/documents?${q}`);
      expect(r.status, q).toBeLessThan(500);
    }
    expect((await h.call("GET", "/api/documents/doc1%27%20OR%201%3D1--")).status).toBe(400);
    expect((await h.call("GET", "/api/documents/%E0%A4%A")).status).toBe(404);
    expect((await h.db.prepare("SELECT count(*) AS n FROM documents").first<{ n: number }>())!.n).toBe(1);
  });
});
