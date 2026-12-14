/**
 * Phase C review: the client save controller, journal, recovery decision and tab lock, against a
 * scripted server that behaves like the Worker. Tests named "BUG:" fail on 6411f54 and
 * demonstrate a finding in studio/docs/REVIEW_PHASE_C.md.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SaveController, type SaveState } from "../app/src/lib/save.ts";
import { MemoryStore, type JournalEntry } from "../app/src/lib/journal.ts";
import { decideRecovery } from "../app/src/lib/recovery.ts";
import { ConflictError, OfflineError, SaveError, type SaveRequest, type SaveResult } from "../app/src/api/types.ts";

type Mode = "ok" | "offline" | "hold";

class Server {
  version = 1;
  source = "v1 text";
  headSaveId: string | null = null;
  modes: Mode[] = [];
  requests: SaveRequest[] = [];
  held: (() => void)[] = [];
  /** Post-fix: every applied save, as the Worker's revisions table keeps it (named checkpoints are never thinned). */
  history: string[] = [];
  apply(source: string, saveId: string | null): SaveResult {
    this.version++;
    this.source = source;
    this.history.push(source);
    this.headSaveId = saveId;
    return { version: this.version, savedAt: new Date().toISOString(), status: "draft" };
  }
  async saveDraft(_id: string, req: SaveRequest): Promise<SaveResult> {
    this.requests.push({ ...req });
    const mode = this.modes.shift() ?? "ok";
    if (mode === "hold") await new Promise<void>((r) => this.held.push(r));
    if (mode === "offline") throw new OfflineError();
    if (req.saveId && req.saveId === this.headSaveId) {
      if (req.source !== this.source) throw new SaveError("save id reused", 422);
      return { version: this.version, savedAt: new Date().toISOString(), status: "draft" };
    }
    if (req.baseVersion !== this.version) throw new ConflictError({ version: this.version, savedAt: new Date().toISOString(), source: this.source, saveId: this.headSaveId });
    return this.apply(req.source, req.saveId ?? null);
  }
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
let ids = 0;
function controller(server: Server, store: MemoryStore, read: () => string, extra: Partial<ConstructorParameters<typeof SaveController>[0]> = {}) {
  const states: SaveState[] = [];
  const ctl = new SaveController({
    api: server,
    store,
    docId: "doc",
    version: server.version,
    savedAt: "2026-12-14T12:00:00.000Z",
    clientId: `tab-${++ids}`,
    read,
    onState: (s) => states.push(s),
    win: new EventTarget() as unknown as Window,
    doc: Object.assign(new EventTarget(), { visibilityState: "visible" }) as unknown as Document,
    newId: () => `save-${++ids}`,
    ...extra,
  });
  return { ctl, states };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("journal", () => {
  it("BUG (minor): continuous typing is not journaled until the first save, up to maxWait (8 s) later", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    server.modes = ["hold"]; // the first save never answers (slow network); irrelevant to the journal
    const { ctl } = controller(server, store, () => text);
    // Type a character every 150 ms for 7 s: the 400 ms journal debounce never fires.
    for (let i = 0; i < 46; i++) {
      text += "x";
      ctl.edited();
      await tick(150);
    }
    // A tab crash now loses ~7 s of writing: the doc promises "no more than the last fraction of a second".
    const e = await store.get("doc");
    expect(e?.source.length ?? 0).toBeGreaterThan(server.source.length + 30);
    ctl.destroy();
  });

  it("BUG: a journal write failure (quota, IDB error) is swallowed; nothing tells the author the local copy is gone", async () => {
    const server = new Server();
    const store = new MemoryStore();
    store.put = async () => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    };
    let text = server.source;
    server.modes = ["offline", "offline", "offline"];
    const { ctl, states } = controller(server, store, () => text);
    text = "Two hours of writing while the network is down.";
    ctl.edited();
    await tick(2000);
    expect(ctl.state.kind).toBe("offline"); // UI: "Not saved. Will save when the connection returns."
    // No state or callback distinguishes "offline, safe on this device" from "offline, only in memory".
    const surfaced = states.some((s) => JSON.stringify(s).toLowerCase().includes("device") || JSON.stringify(s).toLowerCase().includes("local"));
    expect(surfaced).toBe(true);
    ctl.destroy();
  });

  it("BUG: pause() (read-only, step-down, recovery notice) cancels a scheduled journal write without flushing it", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    const { ctl } = controller(server, store, () => text);
    text = "typed just now";
    ctl.edited(); // journal scheduled in 400 ms, save in 1500 ms
    await tick(100);
    ctl.pause(); // e.g. setReadOnly(true) after stepDown(), or any setNotice()
    await tick(5000);
    // The text is on screen but neither journaled nor saved.
    expect(server.source).toBe("v1 text");
    expect((await store.get("doc"))?.source).toBe("typed just now");
    ctl.destroy();
  });
});

describe("conflicts", () => {
  it("BUG: 'Use the other version' keeps no copy of this tab's text anywhere", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    const { ctl } = controller(server, store, () => text);
    server.apply("another device's text", "other-1");
    text = "my paragraph, an hour of work";
    ctl.edited();
    await tick(2000);
    expect(ctl.state.kind).toBe("conflict");
    ctl.resolve("theirs", (t) => (text = t));
    await tick(10);
    // Post-fix: the server's revision history counts as "somewhere" (the fix saves it as a named version).
    const everywhere = [server.source, ...server.history, (await store.get("doc"))?.source, ...(await store.list()).map((e) => e.source)];
    expect(everywhere).toContain("my paragraph, an hour of work");
    ctl.destroy();
  });

  it("BUG (minor): a 409 whose current copy is exactly the text being saved is still shown as a conflict", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let text = server.source;
    const { ctl } = controller(server, store, () => text);
    // Another tab (or a publish) left the server at a newer version holding the very same text.
    server.apply("same words", null);
    text = "same words";
    ctl.edited();
    await tick(2000);
    expect(ctl.state.kind).not.toBe("conflict");
    ctl.destroy();
  });
});

describe("one journal entry per document, shared by every tab", () => {
  // How two live editors of one document arise in one browser profile: a bfcache-restored or
  // frozen owner that did not answer the 'who' handshake, a take-over that timed out (4 s) while
  // the owner was still busy, or two windows racing the 250 ms acquire. The server's 409 protects
  // the server copy; these tests show the LOCAL safety net does not survive it.
  const failing = { saveDraft: async () => Promise.reject(new OfflineError()) };

  it("BUG: tab A's save overwrites tab B's journal entry, so B's unsaved text is gone after B crashes", async () => {
    const server = new Server();
    const store = new MemoryStore(); // IndexedDB is per origin: both tabs share the entry for "doc"
    let textA = server.source;
    let textB = server.source;
    const A = controller(server, store, () => textA);
    const B = controller(server, store, () => textB, { api: failing });
    textB = "v1 text + B's unsaved paragraph";
    B.ctl.edited();
    await tick(500);
    expect((await store.get("doc"))?.source).toBe(textB);
    B.ctl.pause(); // B's tab crashes; its text now exists only in the journal
    textA = "v1 text + A's paragraph";
    A.ctl.edited();
    await tick(2000);
    const everywhere = [server.source, ...(await store.list()).map((e) => e.source)];
    expect(everywhere).toContain("v1 text + B's unsaved paragraph");
    A.ctl.destroy();
    B.ctl.destroy();
  });

  it("BUG: tab A's ack rebases tab B's divergent entry onto A's version, so recovery calls it a plain 'restore' (applying it drops A's edits)", async () => {
    const server = new Server();
    const store = new MemoryStore();
    let textA = server.source;
    let textB = server.source;
    server.modes = ["hold"];
    const A = controller(server, store, () => textA);
    const B = controller(server, store, () => textB, { api: failing });
    textA = "v1 text + A's paragraph";
    A.ctl.edited();
    await tick(1600); // A's save is in flight (journal holds A's text)
    textB = "v1 text + B's unsaved paragraph";
    B.ctl.edited();
    await tick(500); // B journals over it, base v1
    B.ctl.pause(); // B crashes
    server.held.shift()!(); // A's answer arrives → acked → store.rebase(A's text, v2)
    await tick(100);
    expect(server.version).toBe(2);
    const entry = (await store.get("doc")) as JournalEntry;
    expect(entry.source).toBe(textB);
    const d = decideRecovery(entry, { version: server.version, source: server.source, headSaveId: server.headSaveId });
    // B's text was written on v1 and lacks A's paragraph: that is a conflict, not a restore.
    expect(d.kind).toBe("conflict");
    A.ctl.destroy();
    B.ctl.destroy();
  });
});

import { TabLock, type ChannelLike } from "../app/src/lib/tabs.ts";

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

describe("tab handshake", () => {
  it("BUG: two tabs opening the same document within the 250 ms acquire window can both become editors", async () => {
    const channel = hub();
    const a = new TabLock("doc", "tab_a", { channel: channel() });
    const pa = a.acquire(); // A asks "who?"; nobody is listening yet
    await tick(100);
    const b = new TabLock("doc", "tab_b", { channel: channel() }); // B's page finishes loading 100 ms later
    const pb = b.acquire(); // A is still "idle": it records B as a rival but does not answer
    await tick(400);
    const roles = [await pa, await pb];
    // A ("tab_a" < "tab_b") wins its own tie-break; B never heard of A. Observed 1 in 3 in Chromium (e2e-review.cjs).
    expect(roles.filter((r) => r === "owner")).toHaveLength(1);
    a.destroy();
    b.destroy();
  });

  it("SOUND: an established owner answers, and a takeover that times out still hands over", async () => {
    const channel = hub();
    const a = new TabLock("doc", "tab_a", { channel: channel() });
    const pa = a.acquire();
    await tick(300);
    expect(await pa).toBe("owner");
    const b = new TabLock("doc", "tab_b", { channel: channel() });
    const pb = b.acquire();
    await tick(300);
    expect(await pb).toBe("readonly");
    a.destroy();
    b.destroy();
  });
});
