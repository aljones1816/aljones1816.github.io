/**
 * Regression tests for the Phase C review (studio/docs/REVIEW_PHASE_C.md), server side:
 * I6 (conflict versions survive thinning), M3 (identical-content retry), M4 (lone surrogates),
 * M5 (export markers), M7 (list caps are reported), M8 (streamed body limit), M9 (large deletion).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { harness, TEST_DEV_TOKEN, type Harness } from "./harness.ts";
import { handle } from "../src/index.ts";
import { DEV_TOKEN_HEADER } from "../src/auth.ts";
import { MAX_BODY_BYTES } from "../src/http.ts";
import { COALESCE_MS, KEEP, THIN_AFTER_MS } from "../src/store.ts";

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
async function revs(id = "doc1") {
  return (await h.call("GET", `/api/documents/${id}/revisions`)).body as { id: string; kind: string; note?: string; version: number }[];
}
async function sources(id = "doc1") {
  return Promise.all((await revs(id)).map(async (r) => (await h.call("GET", `/api/documents/${id}/revisions/${r.id}`)).body.source as string));
}

describe("I6: the other version of a conflict is kept for good", () => {
  it("survives 'keep mine', later writing the same day, and thinning a week later", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const a = await save("doc1", "A's paragraph, written on the laptop.", 1, { clientId: "devA", saveId: "a1" });
    expect(a.status).toBe(200);
    h.clock.now += 60_000;
    const c = await save("doc1", "B's different text.", 1, { clientId: "devB", saveId: "b1" });
    expect(c.status).toBe(409);
    const k = await save("doc1", "B's different text.", c.body.current.version, { clientId: "devB", saveId: "b2", checkpoint: "checkpoint", name: "Kept after a conflict" });
    expect(k.status).toBe(200);
    h.clock.now += 30 * 60_000;
    const b3 = await save("doc1", "B's different text, continued.", k.body.version, { clientId: "devB", saveId: "b3" });
    expect(b3.status).toBe(200);
    h.clock.now += THIN_AFTER_MS + 86_400_000;
    expect((await save("doc1", "Much later.", b3.body.version, { clientId: "devB", saveId: "b4" })).status).toBe(200);
    expect(await sources()).toContain("A's paragraph, written on the laptop.");
    expect((await revs()).find((r) => r.note === KEEP.conflict)).toBeTruthy();
  });

  it("a checkpoint written on top of another tab's autosave (recovery, take-over) keeps that autosave", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const a = await save("doc1", "tab A's last words", 1, { clientId: "tabA", saveId: "a1" });
    const b = await save("doc1", "tab B's recovered text", a.body.version, { clientId: "tabB", saveId: "b1", checkpoint: "checkpoint", name: "Recovered from this device" });
    expect(b.status).toBe(200);
    // The same tab's own next autosave does not coalesce into a labelled revision.
    h.clock.now += 60_000;
    await save("doc1", "tab A again", b.body.version, { clientId: "tabA", saveId: "a2" });
    h.clock.now += THIN_AFTER_MS + 86_400_000;
    const last = (await h.call("GET", "/api/documents/doc1")).body.version;
    await save("doc1", "later", last, { clientId: "tabA", saveId: "a3" });
    expect(await sources()).toContain("tab A's last words");
    expect((await revs()).find((r) => r.note === KEEP.otherClient)).toBeTruthy();
  });

  it("a restore keeps the autosave it replaced", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const first = (await revs())[0];
    const s = await save("doc1", "written before the restore", 1, { clientId: "t", saveId: "s1" });
    const r = await h.call("POST", `/api/documents/doc1/revisions/${first.id}/restore`, { baseVersion: s.body.version, clientId: "t" });
    expect(r.status).toBe(200);
    expect((await revs()).find((x) => x.note === KEEP.restore)).toBeTruthy();
  });
});

describe("M9: a large deletion starts a new window", () => {
  it("keeps the text from before 'select all, type' even inside one coalescing window", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const long = "A long, careful paragraph. ".repeat(40);
    const s1 = await save("doc1", long, 1, { clientId: "t", saveId: "s1" });
    h.clock.now += 60_000;
    const s2 = await save("doc1", "oops", s1.body.version, { clientId: "t", saveId: "s2" });
    expect(s2.status).toBe(200);
    h.clock.now += 60_000;
    await save("doc1", "oops, more", s2.body.version, { clientId: "t", saveId: "s3" });
    expect(h.clock.now - Date.parse("2026-12-14T12:00:00.000Z")).toBeLessThan(COALESCE_MS);
    expect(await sources()).toContain(long);
    expect((await revs()).find((r) => r.note === KEEP.shrink)).toBeTruthy();
  });

  it("small edits still coalesce", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const s1 = await save("doc1", "one two three", 1, { clientId: "t", saveId: "s1" });
    await save("doc1", "one two", s1.body.version, { clientId: "t", saveId: "s2" });
    expect((await revs()).filter((r) => r.kind === "autosave")).toHaveLength(1);
  });
});

describe("M3: a retry the server already holds is not a conflict", () => {
  it("answers a retried save whose first answer was lost, after an identical publish, with the current version", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const text = `---\ntitle: "Mine"\ndescription: "About it"\ndate: 2026-12-14\n---\n\nmy text\n`;
    const s1 = await save("doc1", text, 1, { clientId: "tabA", saveId: "s1" });
    expect((await h.call("POST", "/api/documents/doc1/publish", { baseVersion: s1.body.version, clientId: "tabB" })).status).toBe(200);
    const retry = await save("doc1", text, 1, { clientId: "tabA", saveId: "s1" });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ version: 3, unchanged: true });
  });

  it("still refuses different text, a rename, or a named version on a stale base", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    await save("doc1", "my text", 1, { clientId: "tabA", saveId: "s1" });
    expect((await save("doc1", "other text", 1, { saveId: "s2" })).status).toBe(409);
    expect((await save("doc1", "my text", 1, { saveId: "s3", slug: "renamed" })).status).toBe(409);
    expect((await save("doc1", "my text", 1, { saveId: "s4", checkpoint: "checkpoint", name: "v" })).status).toBe(409);
  });
});

describe("M4: unpaired surrogates", () => {
  it("are refused with a 400 instead of being stored as U+FFFD and acknowledged", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const r = await save("doc1", "half an emoji: \ud83d end", 1, { clientId: "t", saveId: "s" });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: "invalid", field: "source" });
    // A whole emoji is fine.
    const ok = await save("doc1", "a whole emoji: 😀 end", 1, { clientId: "t", saveId: "s2" });
    expect(ok.status).toBe(200);
    expect((await h.call("GET", "/api/documents/doc1")).body.source).toBe("a whole emoji: 😀 end");
  });
});

describe("M5: export markers", () => {
  it("the JSON export says which revision is the head and which is published", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    const note = (b: string) => `---\ntitle: "N"\ndescription: "D"\ndate: 2026-12-14\n---\n\n${b}\n`;
    await save("doc1", note("v2"), 1, { clientId: "t" });
    const p = await h.call("POST", "/api/documents/doc1/publish", { baseVersion: 2 });
    await save("doc1", note("v4 draft"), 3, { clientId: "t" });
    const exp = (await h.call("GET", "/api/export?format=json&revisions=1")).body;
    const d = exp.documents[0];
    expect(d.publishedRevisionId).toBe(p.body.revisionId);
    const head = exp.revisions.find((r: { id: string }) => r.id === d.headRevisionId);
    expect(head.source).toBe(note("v4 draft"));
    expect(exp.revisions.find((r: { id: string }) => r.id === d.publishedRevisionId).source).toBe(note("v2"));
  });
});

describe("M7: lists report their real size", () => {
  it("sends X-Studio-Total on document and revision lists", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    await save("doc1", "two", 1, { clientId: "t", checkpoint: "checkpoint" });
    expect((await h.call("GET", "/api/documents")).res.headers.get("X-Studio-Total")).toBe("1");
    expect((await h.call("GET", "/api/documents/doc1/revisions")).res.headers.get("X-Studio-Total")).toBe("2");
  });
});

describe("M8: streamed request bodies", () => {
  it("cuts off a chunked body with no Content-Length at the limit", async () => {
    await h.call("POST", "/api/documents", { id: "doc1", collection: "notes" });
    let sent = 0;
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent > MAX_BODY_BYTES * 4) return c.close();
        sent += chunk.byteLength;
        c.enqueue(chunk);
      },
    });
    const req = new Request("http://localhost:8787/api/documents/doc1/draft", {
      method: "PUT",
      headers: { "Content-Type": "application/json", [DEV_TOKEN_HEADER]: TEST_DEV_TOKEN, Origin: "http://localhost:8787" },
      body,
      duplex: "half",
    } as RequestInit);
    const r = await handle(req, h.env);
    expect(r.status).toBe(413);
    expect(sent).toBeLessThan(MAX_BODY_BYTES * 2);
  });
});
