/**
 * Regression tests for the Phase C review (studio/docs/REVIEW_PHASE_C.md), client side. Each
 * started as a failing "BUG" test in studio/review/client.review.test.ts:
 *   I1 journal failures are surfaced, I2 one owner per document (Web Locks and the fallback),
 *   I3 one journal entry per tab, I4 the acknowledged slug, I5 "use theirs" keeps mine,
 *   I7 pause() flushes the journal, I9 an invalid or refused slug never blocks saving,
 *   M1 journal max-wait, M2 urgent save on pagehide, M3 identical-content 409, and a malformed 2xx.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SaveController, type SaveState } from "../src/lib/save.ts";
import { MemoryStore } from "../src/lib/journal.ts";
import { decideRecovery, planRecovery } from "../src/lib/recovery.ts";
import { TabLock, type ChannelLike, type LocksLike } from "../src/lib/tabs.ts";
import { ConflictError, OfflineError, SaveError, type SaveRequest, type SaveResult } from "../src/api/types.ts";

type Mode = "ok" | "offline" | "hold" | "garbage" | "slug-taken";

/** A scripted server like the Worker: replay by save id, 409 on a stale base, full history. */
class Server {
  version = 1;
  source = "v1 text";
  slug = "first";
  headSaveId: string | null = null;
  history: { version: number; source: string; name?: string }[] = [{ version: 1, source: "v1 text" }];
  modes: Mode[] = [];
  requests: (SaveRequest & { urgent?: boolean })[] = [];
  held: (() => void)[] = [];
  apply(source: string, saveId: string | null, name?: string): SaveResult {
    this.version++;
    this.source = source;
    this.headSaveId = saveId;
    this.history.push({ version: this.version, source, ...(name ? { name } : {}) });
    return { version: this.version, savedAt: new Date().toISOString(), status: "draft" };
  }
  async saveDraft(_id: string, req: SaveRequest, opts?: { urgent?: boolean }): Promise<SaveResult> {
    this.requests.push({ ...req, ...(opts?.urgent ? { urgent: true } : {}) });
    const mode = this.modes.shift() ?? "ok";
    if (mode === "hold") await new Promise<void>((r) => this.held.push(r));
    if (mode === "offline") throw new OfflineError();
    if (mode === "slug-taken" && req.slug) throw new SaveError(`Slug "${req.slug}" is already used in notes.`, 422, "slug");
    if (req.saveId && req.saveId === this.headSaveId) {
      if (req.source !== this.source) throw new SaveError("save id reused", 422);
      return { version: this.version, savedAt: new Date().toISOString(), status: "draft" };
    }
    if (req.baseVersion !== this.version) throw new ConflictError({ version: this.version, savedAt: new Date().toISOString(), source: this.source, saveId: this.headSaveId });
    if (req.slug) this.slug = req.slug;
    const r = this.apply(req.source, req.saveId ?? null, req.name);
    return mode === "garbage" ? (null as unknown as SaveResult) : r; // applied, but the answer is unreadable
  }
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
let ids = 0;
function controller(server: Pick<Server, "saveDraft"> & { version: number }, store: MemoryStore, read: () => string, extra: Partial<ConstructorParameters<typeof SaveController>[0]> = {}) {
  const states: SaveState[] = [];
  const docEl = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const win = new EventTarget();
  const ctl = new SaveController({
    api: server,
    store,
    docId: "doc",
    version: server.version,
    savedAt: "2026-12-14T12:00:00.000Z",
    clientId: `tab-${++ids}`,
    read,
    onState: (s) => states.push(s),
    win: win as unknown as Window,
    doc: docEl as unknown as Document,
    newId: () => `save-${++ids}`,
    ...extra,
  });
  return { ctl, states, win, docEl };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("journal", () => {
  it("M1: continuous typing is journaled at least every ~1.5 s, not only when a save happens", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    server.modes = ["hold"];
    const { ctl } = controller(server, store, () => text);
    for (let i = 0; i < 46; i++) {
      text += "x";
      ctl.edited();
      await tick(150);
    }
    const e = await store.get("doc");
    expect(text.length - (e?.source.length ?? 0)).toBeLessThanOrEqual(11); // at most ~1.5 s of typing behind
    ctl.destroy();
  });

  it("I1: a failing journal write is part of the save state (local: failing) and clears when writes work again", async () => {
    const server = new Server();
    const store = new MemoryStore();
    const put = store.put.bind(store);
    let full = true;
    store.put = async (e) => {
      if (full) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      return put(e);
    };
    let text = server.source;
    server.modes = ["offline", "offline", "offline"];
    const { ctl, states } = controller(server, store, () => text);
    text = "Two hours of writing while the network is down.";
    ctl.edited();
    await tick(2000);
    expect(ctl.state).toMatchObject({ kind: "offline", local: "failing" });
    expect(ctl.localHealth).toBe("failing");
    expect(states.some((s) => s.local === "failing")).toBe(true);
    full = false;
    text += " More.";
    ctl.edited();
    await tick(500);
    expect(ctl.state.local).toBeUndefined();
    ctl.destroy();
  });

  it("I1: a store that cannot survive a reload is reported as memory-only", () => {
    const server = new Server();
    const { ctl } = controller(server, new MemoryStore(), () => server.source);
    expect(ctl.localHealth).toBe("memory"); // MemoryStore.durable === false
    ctl.destroy();
  });

  it("I7: pause() journals what is on screen before it stops the timers", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    const { ctl } = controller(server, store, () => text);
    text = "typed just now";
    ctl.edited();
    await tick(100);
    ctl.pause();
    await tick(5000);
    expect(server.source).toBe("v1 text"); // not sent while paused...
    expect((await store.get("doc"))?.source).toBe("typed just now"); // ...but kept
    ctl.destroy();
  });
});

describe("conflicts", () => {
  it("I5: 'Use the other version' saves this tab's text as a named version first", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    const { ctl } = controller(server, store, () => text);
    server.apply("another device's text", "other-1");
    text = "my paragraph, an hour of work";
    ctl.edited();
    await tick(2000);
    expect(ctl.state.kind).toBe("conflict");
    void ctl.resolve("theirs", (t) => (text = t));
    await tick(10);
    expect(server.history.find((h) => h.name === "Set aside in a conflict")?.source).toBe("my paragraph, an hour of work");
    expect(server.source).toBe("another device's text");
    expect(text).toBe("another device's text");
    ctl.destroy();
  });

  it("M3: a 409 whose current copy is exactly the text being saved is not a conflict", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    const { ctl } = controller(server, store, () => text);
    server.apply("same words", null);
    text = "same words";
    ctl.edited();
    await tick(2000);
    expect(ctl.state.kind).toBe("saved");
    expect(ctl.version).toBe(2);
    ctl.destroy();
  });

  it("a head that is this lineage's own earlier save (sent before a reload) is not a conflict", async () => {
    const server = new Server();
    const store = new MemoryStore();
    server.apply("part one, sent by the keepalive request at pagehide", "lost-save");
    let text = "part one, sent by the keepalive request at pagehide, and part two";
    const { ctl } = controller(server, store, () => text, { version: 1, serverSource: "v1 text" });
    void ctl.recovered(1, undefined, undefined, "lost-save"); // the journal entry still carried the unacknowledged id
    await tick(10);
    expect(ctl.state.kind).toBe("saved");
    expect(server.source).toBe(text);
    expect(server.version).toBe(3);
    text += " (and a stranger's save is still a conflict)";
    server.apply("someone else", "stranger");
    ctl.edited();
    await tick(2000);
    expect(ctl.state.kind).toBe("conflict");
    ctl.destroy();
  });

  it("a malformed 2xx is never an acknowledgement: the same save id is re-sent", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    server.modes = ["garbage"];
    const { ctl } = controller(server, store, () => text, { backoff: [100] });
    text = "words";
    ctl.edited();
    await tick(1520);
    expect(ctl.state.kind).toBe("failed");
    await tick(200);
    expect(ctl.state.kind).toBe("saved");
    expect(server.requests.map((r) => r.saveId)).toEqual([server.requests[0].saveId, server.requests[0].saveId]);
    expect(server.history).toHaveLength(2);
    ctl.destroy();
  });
});

describe("I3: one journal entry per tab", () => {
  const failing = { version: 1, saveDraft: async () => Promise.reject(new OfflineError()) };

  it("tab A's save never overwrites or removes tab B's unsaved text", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let textA = server.source;
    let textB = server.source;
    const A = controller(server, store, () => textA);
    const B = controller(failing, store, () => textB);
    textB = "v1 text + B's unsaved paragraph";
    B.ctl.edited();
    await tick(500);
    B.ctl.pause();
    textA = "v1 text + A's paragraph";
    A.ctl.edited();
    await tick(2000);
    expect((await store.list()).map((e) => e.source)).toContain("v1 text + B's unsaved paragraph");
    A.ctl.destroy();
    B.ctl.destroy();
  });

  it("tab A's ack does not re-base tab B's entry, so recovery calls it a conflict", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let textA = server.source;
    let textB = server.source;
    server.modes = ["hold"];
    const A = controller(server, store, () => textA);
    const B = controller(failing, store, () => textB);
    textA = "v1 text + A's paragraph";
    A.ctl.edited();
    await tick(1600);
    textB = "v1 text + B's unsaved paragraph";
    B.ctl.edited();
    await tick(500);
    B.ctl.pause();
    server.held.shift()!();
    await tick(100);
    expect(server.version).toBe(2);
    const entries = await store.listForDoc("doc");
    expect(entries.map((e) => e.source)).toEqual(["v1 text + B's unsaved paragraph"]); // A's own entry was cleared by its ack
    expect(entries[0].baseVersion).toBe(1);
    const server2 = { version: server.version, source: server.source, headSaveId: server.headSaveId };
    expect(decideRecovery(entries[0], server2).kind).toBe("conflict");
    expect(planRecovery(entries, server2).offer?.kind).toBe("conflict");
    A.ctl.destroy();
    B.ctl.destroy();
  });
});

describe("slug", () => {
  it("I4: the acknowledged slug is what the request carried, and a slug typed during the save is sent next", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let slug = "first";
    const saved: (string | undefined)[] = [];
    server.modes = ["hold"];
    const { ctl } = controller(server, store, () => server.source, { slug: "first", extra: () => ({ slug }), onSaved: (r) => saved.push(r.slug) });
    slug = "review-slug";
    ctl.edited();
    await tick(1600);
    expect(server.requests[0].slug).toBe("review-slug");
    slug = "review-slug-final"; // still typing while the request is in flight
    ctl.edited();
    server.held.shift()!();
    await tick(10);
    expect(saved[0]).toBe("review-slug");
    expect(ctl.state.kind).not.toBe("saved");
    await tick(2000);
    expect(server.slug).toBe("review-slug-final");
    expect(ctl.state.kind).toBe("saved");
    expect(ctl.savedSlug).toBe("review-slug-final");
    ctl.destroy();
  });

  it("I9: a slug the server refuses is reported to the field, and the text is saved without it", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    let slug = "first";
    const fieldErrors: string[] = [];
    server.modes = ["slug-taken"];
    const { ctl } = controller(server, store, () => text, { slug: "first", extra: () => ({ slug }), onFieldError: (f, m) => fieldErrors.push(`${f}: ${m}`) });
    slug = "taken";
    text = "body text that must not wait for the slug";
    ctl.edited();
    await tick(2000);
    expect(fieldErrors).toEqual(['slug: Slug "taken" is already used in notes.']);
    expect(server.source).toBe("body text that must not wait for the slug");
    expect(server.slug).toBe("first");
    expect(ctl.rejectedSlug).toBe("taken");
    expect(ctl.state.kind).toBe("saved");
    slug = "free";
    ctl.edited();
    await tick(2000);
    expect(server.slug).toBe("free");
    ctl.destroy();
  });

  it("I9: an invalid slug (the editor's extra() returns none) never reaches a request", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    const { ctl } = controller(server, store, () => text, { slug: "first", extra: () => ({}) });
    text = "body";
    ctl.edited();
    await tick(2000);
    expect(server.requests.every((r) => r.slug === undefined)).toBe(true);
    expect(ctl.state.kind).toBe("saved");
    ctl.destroy();
  });
});

describe("M2: pagehide", () => {
  it("sends the unsaved text at once, marked urgent (keepalive), with the journal write started alongside", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    const { ctl, win } = controller(server, store, () => text);
    text = "typed right before closing";
    ctl.edited();
    win.dispatchEvent(new Event("pagehide"));
    expect(server.requests).toHaveLength(1); // synchronously, before any timer or await
    expect(server.requests[0]).toMatchObject({ source: "typed right before closing", urgent: true });
    await tick(0);
    expect(ctl.state.kind).toBe("saved");
    ctl.destroy();
  });
});

// ---------------------------------------------------------------- I2: tab ownership

/** An in-memory BroadcastChannel: delivers asynchronously to every OTHER endpoint. */
function hub() {
  const ends = new Set<{ fs: Set<(e: MessageEvent) => void> }>();
  return () => {
    const me = { fs: new Set<(e: MessageEvent) => void>() };
    ends.add(me);
    const ch: ChannelLike = {
      postMessage: (m) => {
        for (const e of ends) if (e !== me) for (const f of e.fs) queueMicrotask(() => f({ data: structuredClone(m) } as MessageEvent));
      },
      addEventListener: (_t, f) => me.fs.add(f),
      removeEventListener: (_t, f) => me.fs.delete(f),
      close: () => ends.delete(me),
    };
    return ch;
  };
}

/** A minimal Web Locks LockManager: exclusive locks, ifAvailable, steal, AbortSignal, FIFO queue. */
function lockManager(): LocksLike {
  type Holder = { release: () => void; reject: (e: unknown) => void };
  const held = new Map<string, Holder>();
  const queue = new Map<string, (() => void)[]>();
  const next = (name: string) => queue.get(name)?.shift()?.();
  return {
    request(name, options, cb) {
      return new Promise((resolve, reject) => {
        const grant = () => {
          let release!: () => void;
          const done = new Promise<void>((r) => (release = r));
          held.set(name, { release, reject });
          Promise.resolve(cb({ name }))
            .then(resolve, reject)
            .finally(() => {
              if (held.get(name)?.reject === reject) {
                held.delete(name);
                next(name);
              }
            });
          void done;
        };
        if (options.steal) {
          const prev = held.get(name);
          held.delete(name);
          prev?.reject(new DOMException("stolen", "AbortError"));
          return grant();
        }
        if (!held.has(name)) return grant();
        if (options.ifAvailable) return void Promise.resolve(cb(null)).then(resolve, reject);
        const q = queue.get(name) ?? [];
        q.push(grant);
        queue.set(name, q);
        options.signal?.addEventListener("abort", () => {
          const i = q.indexOf(grant);
          if (i >= 0) q.splice(i, 1);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    },
  };
}

describe("I2: exactly one editing tab", () => {
  it("fallback handshake: two tabs opening within the acquire window give exactly one owner", async () => {
    const channel = hub();
    const a = new TabLock("doc", "tab_b_later_id", { channel: channel(), locks: null });
    const pa = a.acquire();
    await tick(100);
    const b = new TabLock("doc", "tab_a_lower_id", { channel: channel(), locks: null });
    const pb = b.acquire();
    await tick(400);
    expect([await pa, await pb]).toEqual(["owner", "readonly"]); // the earlier claim wins, whatever the ids
    a.destroy();
    b.destroy();
  });

  it("Web Locks: simultaneous acquires give exactly one owner; the reader hears when the owner leaves", async () => {
    const locks = lockManager();
    const channel = hub();
    const released: string[] = [];
    const a = new TabLock("doc", "a", { channel: channel(), locks });
    const b = new TabLock("doc", "b", { channel: channel(), locks, onReleased: () => released.push("b") });
    const both = Promise.all([a.acquire(), b.acquire()]);
    await tick(1100); // the loser waits up to a second for a closing owner before settling for read-only
    const roles = await both;
    expect(roles.filter((r) => r === "owner")).toHaveLength(1);
    expect(roles).toEqual(["owner", "readonly"]);
    a.destroy();
    await tick(0);
    expect(released).toEqual(["b"]);
    b.destroy();
  });

  it("Web Locks: take-over asks the owner to flush, waits for it to let go, and the owner is told", async () => {
    const locks = lockManager();
    const channel = hub();
    const events: string[] = [];
    const a = new TabLock("doc", "a", { channel: channel(), locks, onTakeRequested: async () => void events.push("a flushes"), onLost: () => events.push("a lost") });
    const b = new TabLock("doc", "b", { channel: channel(), locks, onReleased: () => events.push("b released (should not fire during take-over)") });
    expect(await a.acquire()).toBe("owner");
    const pb = b.acquire();
    await tick(1100);
    expect(await pb).toBe("readonly");
    const t = b.takeOver();
    await tick(10);
    await t;
    expect(b.role).toBe("owner");
    expect(a.role).toBe("readonly");
    expect(events).toEqual(["a flushes", "a lost"]);
    a.destroy();
    b.destroy();
  });

  it("Web Locks: a frozen owner that does not answer has its lock stolen after the timeout, and learns it", async () => {
    const locks = lockManager();
    const events: string[] = [];
    const a = new TabLock("doc", "a", { channel: null, locks, onLost: () => events.push("a lost") });
    const b = new TabLock("doc", "b", { channel: null, locks, takeoverMs: 1000 });
    expect(await a.acquire()).toBe("owner");
    const pb = b.acquire();
    await tick(1100);
    expect(await pb).toBe("readonly");
    const t = b.takeOver();
    await tick(1100);
    await t;
    expect(b.role).toBe("owner");
    expect(a.role).toBe("readonly");
    expect(events).toEqual(["a lost"]);
    a.destroy();
    b.destroy();
  });

  it("Web Locks: a tab opened while the owner is closing becomes the editor, not read-only", async () => {
    const locks = lockManager();
    const a = new TabLock("doc", "a", { channel: null, locks });
    const b = new TabLock("doc", "b", { channel: null, locks });
    expect(await a.acquire()).toBe("owner");
    const pb = b.acquire();
    await tick(200);
    a.destroy(); // the old page finishes unloading
    await tick(10);
    expect(await pb).toBe("owner");
    b.destroy();
  });

  it("re-checks ownership on pageshow from the back/forward cache", async () => {
    const locks = lockManager();
    const win = new EventTarget();
    const events: string[] = [];
    const a = new TabLock("doc", "a", { channel: null, locks, win: win as unknown as Window, onLost: () => events.push("a lost") });
    expect(await a.acquire()).toBe("owner");
    // Simulate the lock being gone while the page was frozen (stolen by a tab that has since closed).
    (a as unknown as { held: boolean }).held = false;
    win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await tick(0);
    expect(events).toEqual(["a lost"]);
    a.destroy();
  });
});
