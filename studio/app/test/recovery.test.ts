/**
 * The IndexedDB journal (via fake-indexeddb), crash-recovery decisions, the multi-tab protocol and
 * the HTTP client's error mapping.
 */
import { describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { IdbStore, LEGACY_TAB, MemoryStore, type JournalEntry } from "../src/lib/journal.ts";
import { decideRecovery, planRecovery } from "../src/lib/recovery.ts";
import { TabLock, type ChannelLike } from "../src/lib/tabs.ts";
import { HttpApi } from "../src/api/http.ts";
import { AuthError, ConflictError, NotFoundError, OfflineError, SaveError, type StudioDocument } from "../src/api/types.ts";

const entry = (o: Partial<JournalEntry> = {}): JournalEntry => ({ docId: "d", tabId: "t1", baseVersion: 3, source: "local text", updatedAt: 1, pendingSaveId: null, ...o });

describe("IndexedDB journal", () => {
  const stores = () => [new IdbStore(new IDBFactory(), "t"), new MemoryStore()] as const;

  it("puts, gets, lists and survives a new connection", async () => {
    const factory = new IDBFactory();
    const a = new IdbStore(factory, "survive");
    await a.put(entry());
    await a.put(entry({ docId: "e", source: "other" }));
    const b = new IdbStore(factory, "survive"); // a reload: a fresh connection to the same database
    expect(await b.get("d")).toEqual(entry());
    expect((await b.list()).map((e) => e.docId).sort()).toEqual(["d", "e"]);
  });

  for (const [name, idx] of [
    ["idb", 0],
    ["memory", 1],
  ] as const) {
    it(`${name}: clears only an entry that still holds the confirmed text`, async () => {
      const s = stores()[idx];
      await s.put(entry({ source: "newer" }));
      expect(await s.clearIfSaved("d", "t1", "older")).toBe(false);
      expect((await s.get("d"))?.source).toBe("newer");
      expect(await s.clearIfSaved("d", "t2", "newer")).toBe(false); // another tab's ack never clears it
      expect(await s.clearIfSaved("d", "t1", "newer")).toBe(true);
      expect(await s.get("d")).toBeUndefined();
      expect(await s.clearIfSaved("d", "t1", "newer")).toBe(false);
    });

    it(`${name}: rebases newer text onto a confirmed version, deletes equal text, ignores older versions`, async () => {
      const s = stores()[idx];
      await s.put(entry({ source: "typed after the save", baseVersion: 3, pendingSaveId: "p1" }));
      await s.rebase("d", "t2", "another tab's save", 4); // I3: never moves another tab's entry
      expect(await s.get("d", "t1")).toMatchObject({ baseVersion: 3, pendingSaveId: "p1" });
      await s.rebase("d", "t1", "what was saved", 4);
      expect(await s.get("d")).toMatchObject({ source: "typed after the save", baseVersion: 4, pendingSaveId: null });
      await s.rebase("d", "t1", "stale ack", 2);
      expect((await s.get("d"))?.baseVersion).toBe(4);
      await s.rebase("d", "t1", "typed after the save", 5);
      expect(await s.get("d")).toBeUndefined();
    });

    it(`${name}: keeps one entry per tab; get() without a tab is the newest; listForDoc is newest first`, async () => {
      const s = stores()[idx];
      await s.put(entry({ tabId: "a", source: "tab a", updatedAt: 10 }));
      await s.put(entry({ tabId: "b", source: "tab b", updatedAt: 20 }));
      await s.put(entry({ docId: "other", tabId: "a", source: "x", updatedAt: 30 }));
      expect((await s.get("d", "a"))?.source).toBe("tab a");
      expect((await s.get("d"))?.source).toBe("tab b");
      expect((await s.listForDoc("d")).map((e) => e.tabId)).toEqual(["b", "a"]);
      await s.remove("d", "b");
      expect((await s.listForDoc("d")).map((e) => e.tabId)).toEqual(["a"]);
      expect(await s.list()).toHaveLength(2);
    });

    it(`${name}: caches documents for offline opening`, async () => {
      const s = stores()[idx];
      const doc = { id: "d", source: "x", version: 2 } as StudioDocument;
      await s.putDoc(doc);
      expect((await s.getDoc("d"))?.doc).toMatchObject({ id: "d", version: 2 });
    });
  }

  it("upgrades a v1 journal (one entry per document) without losing entries", async () => {
    const factory = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const req = factory.open("upgrade", 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("journal", { keyPath: "docId" }).put({ docId: "d", baseVersion: 2, source: "written before the upgrade", updatedAt: 5, pendingSaveId: null });
        req.result.createObjectStore("docs", { keyPath: "id" });
      };
      req.onsuccess = () => (req.result.close(), resolve());
      req.onerror = () => reject(req.error);
    });
    const s = new IdbStore(factory, "upgrade");
    expect(await s.listForDoc("d")).toEqual([{ docId: "d", tabId: LEGACY_TAB, baseVersion: 2, source: "written before the upgrade", updatedAt: 5, pendingSaveId: null }]);
  });

  it("serializes concurrent writes: the last put wins", async () => {
    const s = new IdbStore(new IDBFactory(), "order");
    await Promise.all(Array.from({ length: 20 }, (_, i) => s.put(entry({ source: `v${i}` }))));
    expect((await s.get("d"))?.source).toBe("v19");
  });
});

describe("decideRecovery", () => {
  const server = { version: 3, source: "server text", headSaveId: "s-other" };
  it("does nothing without an entry", () => expect(decideRecovery(undefined, server).kind).toBe("none"));
  it("silently discards an entry equal to the server copy", () => expect(decideRecovery(entry({ source: "server text" }), server).kind).toBe("discard"));
  it("offers restore when local text sits on the server's current version", () => expect(decideRecovery(entry({ baseVersion: 3 }), server).kind).toBe("restore"));
  it("is a conflict, never auto-applied, when the server moved on", () => {
    const d = decideRecovery(entry({ baseVersion: 2 }), server);
    expect(d.kind).toBe("conflict");
  });
  it("is a conflict when the server went backwards (restored from backup)", () => expect(decideRecovery(entry({ baseVersion: 9 }), server).kind).toBe("conflict"));
  it("recognises its own lost save: the server's newer version came from this device", () => {
    const d = decideRecovery(entry({ baseVersion: 2, pendingSaveId: "s-mine" }), { ...server, headSaveId: "s-mine" });
    expect(d).toMatchObject({ kind: "restore", entry: { baseVersion: 3 } });
  });
  it("does not trust a pending id that is not the server's head", () => expect(decideRecovery(entry({ baseVersion: 2, pendingSaveId: "s-mine" }), server).kind).toBe("conflict"));
});

describe("planRecovery (one entry per tab)", () => {
  const server = { version: 3, source: "server text", headSaveId: null };
  it("discards what the server has, offers the newest of the rest, and skips this tab's own entry", () => {
    const plan = planRecovery(
      [
        entry({ tabId: "old-load", baseVersion: 3, source: "server text", updatedAt: 1 }),
        entry({ tabId: "crashed", baseVersion: 2, source: "written on v2", updatedAt: 5 }),
        entry({ tabId: "reloaded", baseVersion: 3, source: "written on v3", updatedAt: 9 }),
        entry({ tabId: "me", baseVersion: 3, source: "what I am typing", updatedAt: 99 }),
      ],
      server,
      "me",
    );
    expect(plan.discard.map((e) => e.tabId)).toEqual(["old-load"]);
    expect(plan.offer).toMatchObject({ kind: "restore", entry: { tabId: "reloaded" } });
    expect(plan.more).toBe(1);
  });
  it("judges another tab's entry on its own base: written before the server moved on, it is a conflict", () => {
    const plan = planRecovery([entry({ tabId: "b", baseVersion: 1, source: "B's text" })], { version: 2, source: "A's text", headSaveId: "a1" });
    expect(plan.offer?.kind).toBe("conflict");
  });
});

/** An in-memory BroadcastChannel: every lock gets its own end; messages are async like the real one. */
function bus() {
  const ends: Set<(m: unknown) => void> = new Set();
  return (): ChannelLike => {
    const listeners = new Set<(e: MessageEvent) => void>();
    const deliver = (m: unknown) => listeners.forEach((f) => f({ data: m } as MessageEvent));
    ends.add(deliver);
    return {
      postMessage: (m) => ends.forEach((d) => d !== deliver && setTimeout(() => d(structuredClone(m)), 1)),
      addEventListener: (_t, f) => listeners.add(f),
      removeEventListener: (_t, f) => listeners.delete(f),
      close: () => ends.delete(deliver),
    };
  };
}

describe("TabLock", () => {
  it("makes the second tab read-only and hands over on request after the owner flushes", async () => {
    vi.useFakeTimers();
    const ch = bus();
    const events: string[] = [];
    const a = new TabLock("doc", "tab-a", { channel: ch(), waitMs: 50, onTakeRequested: async () => void events.push("a flushes"), onLost: () => events.push("a lost") });
    const pa = a.acquire();
    await vi.advanceTimersByTimeAsync(60);
    expect(await pa).toBe("owner");
    const b = new TabLock("doc", "tab-b", { channel: ch(), waitMs: 50, onReleased: () => events.push("b released") });
    const pb = b.acquire();
    await vi.advanceTimersByTimeAsync(60);
    expect(await pb).toBe("readonly");
    const t = b.takeOver();
    await vi.advanceTimersByTimeAsync(20);
    await t;
    expect(b.role).toBe("owner");
    expect(a.role).toBe("readonly");
    expect(events).toEqual(["a flushes", "a lost"]);
    // A third tab now meets b as the owner.
    const c = new TabLock("doc", "tab-c", { channel: ch(), waitMs: 50 });
    const pc = c.acquire();
    await vi.advanceTimersByTimeAsync(60);
    expect(await pc).toBe("readonly");
    // When b closes, the read-only tabs are told.
    const seen: string[] = [];
    (c as unknown as { o: { onReleased: () => void } }).o.onReleased = () => seen.push("c told");
    b.destroy();
    await vi.advanceTimersByTimeAsync(5);
    expect(seen).toEqual(["c told"]);
    vi.useRealTimers();
  });

  it("breaks a tie between two tabs opening at once by tab id", async () => {
    vi.useFakeTimers();
    const ch = bus();
    const a = new TabLock("doc", "tab-1", { channel: ch(), waitMs: 50 });
    const b = new TabLock("doc", "tab-2", { channel: ch(), waitMs: 50 });
    const [ra, rb] = [a.acquire(), b.acquire()];
    await vi.advanceTimersByTimeAsync(60);
    expect([await ra, await rb]).toEqual(["owner", "readonly"]);
    vi.useRealTimers();
  });

  it("does not care about other documents, and takes over even if the owner never answers", async () => {
    vi.useFakeTimers();
    const ch = bus();
    const other = new TabLock("other-doc", "tab-a", { channel: ch(), waitMs: 50 });
    const po = other.acquire();
    await vi.advanceTimersByTimeAsync(60);
    await po;
    const b = new TabLock("doc", "tab-b", { channel: ch(), waitMs: 50, takeoverMs: 500 });
    const pb = b.acquire();
    await vi.advanceTimersByTimeAsync(60);
    expect(await pb).toBe("owner");
    // A frozen owner: claims the document but never answers "take".
    const frozen = new TabLock("doc", "tab-z", { channel: ch(), waitMs: 50 });
    frozen.role = "readonly";
    b.role = "readonly";
    const t = b.takeOver();
    await vi.advanceTimersByTimeAsync(600);
    await t;
    expect(b.role).toBe("owner");
    vi.useRealTimers();
  });

  it("without BroadcastChannel every tab edits (the server's 409 is the guard)", async () => {
    expect(await new TabLock("doc", "x", { channel: null }).acquire()).toBe("owner");
  });
});

describe("HttpApi error mapping", () => {
  const respond = (status: number, body: unknown, init: ResponseInit = {}) => vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, ...init }));
  const api = (f: typeof fetch, online = true) => new HttpApi({ fetch: f, clientId: "tab-x", online: () => online });
  const req = { source: "s", baseVersion: 2, saveId: "id-1" };

  it("sends the save with its id, base version and tab id", async () => {
    const f = respond(200, { version: 3, savedAt: "t", status: "draft" });
    await api(f as unknown as typeof fetch).saveDraft("doc 1", req);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/documents/doc%201/draft");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ source: "s", baseVersion: 2, saveId: "id-1", clientId: "tab-x" });
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("maps 409 to ConflictError with the server's copy", async () => {
    const f = respond(409, { error: "conflict", current: { version: 5, savedAt: "t", source: "theirs", saveId: "o" } });
    const e = await api(f as unknown as typeof fetch).saveDraft("d", req).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictError);
    expect(e.current).toMatchObject({ version: 5, source: "theirs" });
  });

  it("maps network failure and navigator offline to OfflineError", async () => {
    const boom = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await api(boom as unknown as typeof fetch).saveDraft("d", req).catch((x) => x)).toBeInstanceOf(OfflineError);
    const never = vi.fn();
    expect(await api(never as unknown as typeof fetch, false).saveDraft("d", req).catch((x) => x)).toBeInstanceOf(OfflineError);
    expect(never).not.toHaveBeenCalled();
  });

  it("maps 401 and an Access login redirect to AuthError", async () => {
    expect(await api(respond(401, { error: "unauthenticated" }) as unknown as typeof fetch).listDocuments().catch((x) => x)).toBeInstanceOf(AuthError);
    expect(await api(respond(302, "", { headers: { Location: "https://team.cloudflareaccess.com/login" } }) as unknown as typeof fetch).listDocuments().catch((x) => x)).toBeInstanceOf(AuthError);
  });

  it("maps 404 and other statuses, keeping the status for retry decisions", async () => {
    expect(await api(respond(404, { error: "not_found", message: "No document" }) as unknown as typeof fetch).getDocument("d").catch((x) => x)).toBeInstanceOf(NotFoundError);
    const big = await api(respond(413, { error: "too_large", message: "A document can be at most 1 MB." }) as unknown as typeof fetch).saveDraft("d", req).catch((x) => x);
    expect(big).toBeInstanceOf(SaveError);
    expect(big.message).toBe("A document can be at most 1 MB.");
    expect(big.definitive).toBe(true);
    const gw = await api(respond(502, "<html>Bad gateway</html>") as unknown as typeof fetch).saveDraft("d", req).catch((x) => x);
    expect(gw).toBeInstanceOf(SaveError);
    expect(gw.definitive).toBe(false);
  });
});
