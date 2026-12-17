import { beforeEach, describe, expect, it } from "vitest";
import { CHECKPOINT_MS, FakeApi, publicUrl, statusOf } from "../src/api/fake.ts";
import { ConflictError, OfflineError, SaveError } from "../src/api/types.ts";
import { setFrontmatterField } from "@survey-studio/render";

/** In-memory Storage so tests never touch localStorage or each other. */
function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

describe("FakeApi", () => {
  let clock: number;
  let api: FakeApi;
  let storage: ReturnType<typeof memoryStorage>;

  beforeEach(() => {
    clock = Date.parse("2026-12-14T12:00:00Z");
    storage = memoryStorage();
    api = new FakeApi({ storage, latency: [0, 0], now: () => clock });
  });

  it("seeds from the site's real content", async () => {
    const all = await api.listDocuments();
    const notes = all.filter((d) => d.collection === "notes");
    expect(notes.some((d) => d.slug === "make-retries-safe")).toBe(true);
    expect(all.some((d) => d.collection === "pages")).toBe(true);
    // Living Terrain carries unpublished changes; the placeholder is a draft.
    expect(all.find((d) => d.slug === "living-terrain")?.status).toBe("changed");
    expect(all.find((d) => d.id === "notes-untitled-draft")?.status).toBe("draft");
  });

  it("deletes a draft or a published document with its history, refuses a stale one, and is idempotent", async () => {
    const d = await api.createDocument("notes");
    await expect(api.deleteDocument(d.id, d.version + 1)).rejects.toMatchObject({ code: "changed" });
    expect(await api.deleteDocument(d.id, d.version)).toEqual({ rebuild: null });
    await expect(api.getDocument(d.id)).rejects.toThrow();
    expect((await api.listDocuments()).some((x) => x.id === d.id)).toBe(false);
    expect(await api.deleteDocument(d.id, d.version)).toEqual({ rebuild: null }); // already gone: fine
    const pub = (await api.listDocuments()).find((x) => x.status === "published")!;
    const full = await api.getDocument(pub.id);
    expect((await api.deleteDocument(pub.id, full.version)).rebuild).not.toBeNull();
    expect((await api.listDocuments()).some((x) => x.id === pub.id)).toBe(false);
  });

  it("filters and searches the library", async () => {
    const drafts = await api.listDocuments({ status: "draft" });
    expect(drafts.length).toBeGreaterThan(0);
    expect(drafts.every((d) => d.status === "draft")).toBe(true);
    const hits = await api.listDocuments({ search: "retries" });
    expect(hits.map((d) => d.slug)).toContain("make-retries-safe");
    expect(await api.listDocuments({ search: "zzzz-not-a-word" })).toEqual([]);
    const pages = await api.listDocuments({ collection: "pages" });
    expect(pages.every((d) => d.collection === "pages")).toBe(true);
  });

  it("never returns document source in summaries", async () => {
    const [first] = await api.listDocuments();
    expect("source" in first).toBe(false);
    expect("publishedSource" in first).toBe(false);
  });

  it("saves against a base version, bumps the version and persists", async () => {
    const doc = await api.getDocument("notes-make-retries-safe");
    const source = doc.source + "\nA new line.\n";
    const res = await api.saveDraft(doc.id, { source, baseVersion: doc.version });
    expect(res.version).toBe(doc.version + 1);
    expect(res.status).toBe("changed");
    // A fresh instance over the same storage sees the save.
    const again = new FakeApi({ storage, latency: [0, 0], now: () => clock });
    expect((await again.getDocument(doc.id)).source).toBe(source);
  });

  it("rejects a stale base version with a ConflictError carrying the other copy", async () => {
    const doc = await api.getDocument("notes-make-retries-safe");
    await api.saveDraft(doc.id, { source: doc.source + "x", baseVersion: doc.version });
    const err = await api.saveDraft(doc.id, { source: doc.source + "y", baseVersion: doc.version }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).current.source).toBe(doc.source + "x");
  });

  it("simulates offline, server failures and another tab", async () => {
    const doc = await api.getDocument("notes-make-retries-safe");
    api.sim.offline = true;
    await expect(api.saveDraft(doc.id, { source: "a", baseVersion: doc.version })).rejects.toBeInstanceOf(OfflineError);
    api.sim.offline = false;
    api.sim.failNext = 1;
    await expect(api.saveDraft(doc.id, { source: "a", baseVersion: doc.version })).rejects.toBeInstanceOf(SaveError);
    api.sim.conflictNext = true;
    await expect(api.saveDraft(doc.id, { source: "a", baseVersion: doc.version })).rejects.toBeInstanceOf(ConflictError);
    // Nothing was written by any of those attempts.
    expect((await api.getDocument(doc.id)).source).toBe(doc.source);
  });

  it("keeps a revision checkpoint at most every ten minutes, plus explicit ones", async () => {
    const id = "notes-make-retries-safe";
    const count = async () => (await api.listRevisions(id)).length;
    let d = await api.getDocument(id);
    clock += CHECKPOINT_MS + 1; // the imported revision is now old enough
    await api.saveDraft(id, { source: d.source + "1", baseVersion: d.version });
    const afterFirst = await count();
    d = await api.getDocument(id);
    clock += 60_000;
    await api.saveDraft(id, { source: d.source + "2", baseVersion: d.version });
    expect(await count()).toBe(afterFirst);
    d = await api.getDocument(id);
    await api.saveDraft(id, { source: d.source + "3", baseVersion: d.version, checkpoint: "mode-switch" });
    expect(await count()).toBe(afterFirst + 1);
    expect((await api.listRevisions(id))[0].reason).toBe("mode-switch");
  });

  it("restores a revision as a new version without deleting history", async () => {
    const id = "notes-make-retries-safe";
    const d = await api.getDocument(id);
    await api.saveDraft(id, { source: d.source + "\nchanged\n", baseVersion: d.version, checkpoint: "autosave" });
    const revs = await api.listRevisions(id);
    const oldest = await api.getRevision(id, revs.at(-1)!.id);
    expect("source" in revs[0]).toBe(false); // lists stay small; sources come one at a time
    const cur = await api.getDocument(id);
    const restored = await api.restoreRevision(id, oldest.id, cur.version);
    expect(restored.source).toBe(oldest.source);
    expect(restored.version).toBe(cur.version + 1);
    expect(restored.status).toBe("published");
    const after = await api.listRevisions(id);
    expect(after.length).toBe(revs.length + 1);
    expect(after[0].reason).toBe("restored");
  });

  it("blocks publishing on errors and reports warnings separately", async () => {
    const plan = await api.publishPlan("notes-untitled-draft");
    expect(plan.blocking).toBe(true);
    const errors = plan.checks.filter((c) => c.level === "error").map((c) => c.message).join("\n");
    expect(errors).toMatch(/description/i);
    expect(errors).toMatch(/mystery-embed/);
    expect(plan.checks.some((c) => c.level === "warning" && /alt/i.test(c.message))).toBe(true);
    expect(plan.diff.firstPublish).toBe(true);
    await expect(api.publish("notes-untitled-draft")).rejects.toBeInstanceOf(SaveError);
    expect((await api.getDocument("notes-untitled-draft")).status).toBe("draft");
  });

  it("plans and publishes an update, leaving the public copy untouched on failure", async () => {
    const id = (await api.listDocuments()).find((d) => d.slug === "living-terrain")!.id;
    const plan = await api.publishPlan(id);
    expect(plan.blocking).toBe(false);
    expect(plan.path).toBe("src/content/workbench/living-terrain.md");
    expect(plan.url).toBe("https://alanjones.dev/workbench/#living-terrain");
    expect(plan.diff.blocksAdded).toBeGreaterThan(0);
    expect(plan.diff.hunks.length).toBeGreaterThan(0);

    const before = await api.getDocument(id);
    api.sim.publishFailAt = "record";
    const steps: string[] = [];
    await expect(api.publish(id, (s) => steps.push(s))).rejects.toThrow(/Nothing was published/);
    expect(steps).toEqual(["validate", "render", "record"]);
    expect((await api.getDocument(id)).publishedSource).toBe(before.publishedSource);

    const res = await api.publish(id);
    expect(res.url).toBe(plan.url);
    const after = await api.getDocument(id);
    expect(after.status).toBe("published");
    expect(after.publishedSource).toBe(after.source);
    expect((await api.listRevisions(id))[0].reason).toBe("published");
  });

  it("creates drafts with unique slugs and the collection's fields", async () => {
    const a = await api.createDocument("workbench");
    const b = await api.createDocument("workbench");
    expect(a.slug).toBe("untitled");
    expect(b.slug).toBe("untitled-2");
    expect(a.status).toBe("draft");
    expect(a.source).toMatch(/status: "idea"/);
  });

  it("validates a slug change and refuses one that is taken", async () => {
    const d = await api.getDocument("notes-make-retries-safe");
    const taken = (await api.listDocuments({ collection: "notes" })).find((x) => x.id !== d.id)!.slug;
    await expect(api.saveDraft(d.id, { source: d.source, baseVersion: d.version, slug: taken })).rejects.toBeInstanceOf(SaveError);
  });

  it("derives status from the working and public copies", () => {
    expect(statusOf({ source: "a", publishedSource: null })).toBe("draft");
    expect(statusOf({ source: "a", publishedSource: "a" })).toBe("published");
    expect(statusOf({ source: "b", publishedSource: "a" })).toBe("changed");
    expect(publicUrl({ collection: "notes", slug: "x" })).toBe("https://alanjones.dev/notes/x/");
    expect(publicUrl({ collection: "pages", slug: "about" })).toBe("https://alanjones.dev/about/");
  });

  it("updates title metadata when frontmatter changes", async () => {
    const d = await api.getDocument("notes-make-retries-safe");
    await api.saveDraft(d.id, { source: setFrontmatterField(d.source, "title", "Retitled"), baseVersion: d.version });
    expect((await api.listDocuments({ search: "retitled" }))[0]?.title).toBe("Retitled");
  });
});
