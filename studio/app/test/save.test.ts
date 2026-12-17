/**
 * The save controller as a state machine, against a scripted server that behaves like the Worker
 * (optimistic concurrency, idempotent save ids) and can drop requests or answers on demand.
 * Invariant checked on every state change: "saved" is only ever shown when the server holds
 * exactly the text in the editor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SaveController, type SaveState } from "../src/lib/save.ts";
import { MemoryStore } from "../src/lib/journal.ts";
import { AuthError, ConflictError, OfflineError, SaveError, type SaveRequest, type SaveResult } from "../src/api/types.ts";

type Mode = "ok" | "offline" | "lost" | "fail503" | "applied502" | "too-large" | "auth" | "hold";

class Server {
  version = 1;
  source = "v1 text";
  headSaveId: string | null = null;
  history: { version: number; source: string; saveId?: string }[] = [{ version: 1, source: "v1 text" }];
  modes: Mode[] = [];
  requests: SaveRequest[] = [];
  held: { resolve: () => void }[] = [];

  private apply(req: SaveRequest): SaveResult {
    this.version++;
    this.source = req.source;
    this.headSaveId = req.saveId ?? null;
    this.history.push({ version: this.version, source: req.source, saveId: req.saveId });
    return { version: this.version, savedAt: new Date(Date.now()).toISOString(), status: "draft" };
  }

  /** Another tab saves. */
  external(source: string) {
    this.apply({ source, baseVersion: this.version, saveId: `other-${this.version}` });
  }

  async saveDraft(_id: string, req: SaveRequest): Promise<SaveResult> {
    this.requests.push({ ...req });
    const mode = this.modes.shift() ?? "ok";
    if (mode === "hold") await new Promise<void>((resolve) => this.held.push({ resolve }));
    if (mode === "offline") throw new OfflineError();
    if (mode === "fail503") throw new SaveError("The server returned 503.", 503);
    if (mode === "too-large") throw new SaveError("A document can be at most 1 MB.", 413);
    if (mode === "auth") throw new AuthError();
    // Replay of an applied save: answer as success (what the Worker does).
    if (req.saveId && req.saveId === this.headSaveId) {
      if (req.source !== this.source) throw new SaveError("save id reused", 422);
      return { version: this.version, savedAt: new Date().toISOString(), status: "draft" };
    }
    if (req.baseVersion !== this.version) throw new ConflictError({ version: this.version, savedAt: new Date().toISOString(), source: this.source, saveId: this.headSaveId });
    const r = this.apply(req);
    if (mode === "lost") throw new OfflineError(); // applied, but the answer never arrives
    if (mode === "applied502") throw new SaveError("Bad gateway", 502);
    return r;
  }
}

class Win extends EventTarget {}

let server: Server;
let store: MemoryStore;
let text: string;
let states: SaveState[];
let ctl: SaveController;
let win: Win;
let docEl: EventTarget & { visibilityState: DocumentVisibilityState };
let ids = 0;

function make(extra: Partial<ConstructorParameters<typeof SaveController>[0]> = {}) {
  ctl = new SaveController({
    api: server,
    store,
    docId: "doc",
    version: server.version,
    savedAt: "2026-12-14T12:00:00.000Z",
    clientId: "tab-1",
    read: () => text,
    onState: (s) => {
      states.push(s);
      // The core promise: never "Saved" unless the server holds exactly what is on screen.
      if (s.kind === "saved") expect(server.source).toBe(text);
    },
    win: win as unknown as Window,
    doc: docEl as unknown as Document,
    newId: () => `save-${++ids}`,
    ...extra,
  });
  return ctl;
}

const type = (t: string) => {
  text = t;
  ctl.edited();
};
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
  server = new Server();
  store = new MemoryStore();
  text = server.source;
  states = [];
  ids = 0;
  win = new Win();
  docEl = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  make();
});
afterEach(() => {
  ctl.destroy();
  vi.useRealTimers();
});

describe("SaveController", () => {
  it("journals first, then saves after the idle delay, then clears the journal", async () => {
    type("v1 text and more");
    expect(ctl.state.kind).toBe("unsaved");
    await tick(450);
    expect(await store.get("doc")).toMatchObject({ baseVersion: 1, source: "v1 text and more" });
    expect(server.requests).toHaveLength(0);
    await tick(1100);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({ baseVersion: 1, clientId: "tab-1", saveId: "save-1" });
    expect(ctl.state.kind).toBe("saved");
    expect(server.source).toBe("v1 text and more");
    await tick(0);
    expect(await store.get("doc")).toBeUndefined();
  });

  it("saves at least every maxWait while typing never pauses", async () => {
    for (let i = 0; i < 40; i++) {
      type(`typing ${i}`);
      await tick(500);
    }
    // 20 s of continuous typing with an 8 s ceiling: at least two saves happened mid-stream.
    expect(server.requests.length).toBeGreaterThanOrEqual(2);
    await tick(2000);
    expect(server.source).toBe("typing 39");
    expect(ctl.state.kind).toBe("saved");
  });

  it("stays 'unsaved' when typing during an in-flight save, then saves the newer text", async () => {
    server.modes = ["hold"];
    type("first");
    await tick(1600);
    expect(ctl.state.kind).toBe("saving");
    type("first and second");
    expect(ctl.state.kind).toBe("unsaved");
    server.held.shift()!.resolve();
    await tick(0);
    // The server confirmed "first", but the editor holds more: not saved.
    expect(server.source).toBe("first");
    expect(ctl.state.kind).toBe("unsaved");
    await tick(2000);
    expect(server.source).toBe("first and second");
    expect(ctl.state.kind).toBe("saved");
    expect(server.requests[1].baseVersion).toBe(2);
  });

  it("goes offline, keeps everything in the journal, and saves when back online", async () => {
    server.modes = ["offline", "offline", "offline"];
    type("written offline");
    await tick(1600);
    expect(ctl.state.kind).toBe("offline");
    type("written offline, more");
    await tick(1000);
    expect(await store.get("doc")).toMatchObject({ source: "written offline, more", baseVersion: 1 });
    expect(server.source).toBe("v1 text");
    win.dispatchEvent(new Event("online"));
    await tick(10);
    // Retries continue (backoff) until one gets through.
    await tick(30_000);
    expect(ctl.state.kind).toBe("saved");
    expect(server.source).toBe("written offline, more");
    await tick(0);
    expect(await store.get("doc")).toBeUndefined();
  });

  it("re-sends a save whose answer was lost with the same id: no false conflict, no duplicate", async () => {
    server.modes = ["lost"];
    type("text A");
    await tick(1600);
    expect(ctl.state.kind).toBe("offline");
    expect(server.version).toBe(2); // the server did apply it
    expect(await store.get("doc")).toMatchObject({ pendingSaveId: "save-1" });
    type("text A, then B");
    await tick(30_000);
    expect(ctl.state.kind).toBe("saved");
    expect(server.source).toBe("text A, then B");
    // The retry replayed save-1, then sent B on top of version 2.
    expect(server.requests.map((r) => [r.saveId, r.baseVersion])).toEqual([
      ["save-1", 1],
      ["save-1", 1],
      ["save-2", 2],
    ]);
    expect(server.history.map((h) => h.version)).toEqual([1, 2, 3]);
    expect(states.some((s) => s.kind === "conflict")).toBe(false);
  });

  it("treats a gateway error after the server applied the save the same way", async () => {
    server.modes = ["applied502"];
    type("text A");
    await tick(1600);
    expect(ctl.state).toMatchObject({ kind: "failed" });
    await tick(5000);
    expect(ctl.state.kind).toBe("saved");
    expect(server.history).toHaveLength(2);
  });

  it("retries failures with backoff and reports when the next retry is", async () => {
    server.modes = ["fail503", "fail503"];
    type("x");
    await tick(1600);
    const failed = ctl.state as Extract<SaveState, { kind: "failed" }>;
    expect(failed.kind).toBe("failed");
    expect(failed.retryAt! - Date.now()).toBeGreaterThan(800);
    expect(failed.retryAt! - Date.now()).toBeLessThanOrEqual(1000);
    await tick(900);
    expect(ctl.state.kind).toBe("failed");
    await tick(2000);
    expect(ctl.state.kind).toBe("saved");
    expect(server.requests).toHaveLength(3);
  });

  it("drops a definitively rejected save so a corrected text can go through", async () => {
    server.modes = ["too-large"];
    type("huge");
    await tick(1600);
    expect(ctl.state).toMatchObject({ kind: "failed", message: "A document can be at most 1 MB." });
    type("smaller");
    await tick(1600);
    expect(ctl.state.kind).toBe("saved");
    expect(server.requests.map((r) => r.source)).toEqual(["huge", "smaller"]);
    expect(server.requests[1].saveId).not.toBe(server.requests[0].saveId);
  });

  it("keeps edits and retries on an expired session", async () => {
    server.modes = ["auth"];
    type("y");
    await tick(1600);
    expect(ctl.state).toMatchObject({ kind: "failed", message: expect.stringMatching(/Sign in again/) });
    expect(await store.get("doc")).toMatchObject({ source: "y" });
    await tick(1000);
    expect(ctl.state.kind).toBe("saved");
  });

  it("stops at a conflict, keeps journaling, and 'keep mine' saves on top so both stay in history", async () => {
    server.external("from the other tab");
    type("mine");
    await tick(1600);
    expect(ctl.state).toMatchObject({ kind: "conflict", theirs: { version: 2, source: "from the other tab" } });
    const before = server.requests.length;
    type("mine, edited more");
    await tick(5000);
    expect(server.requests.length).toBe(before); // nothing sent while in conflict
    expect(await store.get("doc")).toMatchObject({ source: "mine, edited more", baseVersion: 1 });
    void ctl.resolve("mine");
    await tick(10);
    expect(ctl.state.kind).toBe("saved");
    expect(server.requests.at(-1)).toMatchObject({ baseVersion: 2, checkpoint: "checkpoint", name: "Kept after a conflict" });
    expect(server.history.map((h) => h.source)).toEqual(["v1 text", "from the other tab", "mine, edited more"]);
  });

  it("'use theirs' first keeps this tab's text as a named version, then puts theirs on top (I5)", async () => {
    server.external("theirs");
    type("mine");
    await tick(1600);
    const done = ctl.resolve("theirs", (t) => (text = t));
    await tick(10);
    expect(await done).toBe(true);
    expect(text).toBe("theirs");
    expect(ctl.state.kind).toBe("saved");
    expect(server.history.map((h) => h.source)).toEqual(["v1 text", "theirs", "mine", "theirs"]);
    expect(server.requests.slice(-2)).toMatchObject([
      { source: "mine", baseVersion: 2, checkpoint: "checkpoint", name: "Set aside in a conflict" },
      { source: "theirs", baseVersion: 3, checkpoint: "checkpoint", name: "Used the other version" },
    ]);
    expect(ctl.version).toBe(4);
    expect(await store.get("doc")).toBeUndefined();
  });

  it("'use theirs' that cannot reach the studio changes nothing and stays in conflict", async () => {
    server.external("theirs");
    type("mine");
    await tick(1600);
    server.modes = ["offline"];
    const done = ctl.resolve("theirs", (t) => (text = t));
    await tick(10);
    expect(await done).toBe(false);
    expect(text).toBe("mine");
    expect(ctl.state).toMatchObject({ kind: "conflict", error: expect.stringMatching(/Nothing changed/) });
    expect((await store.get("doc"))?.source).toBe("mine");
  });

  it("saves a named checkpoint even when the text is unchanged", async () => {
    expect(await ctl.save("checkpoint", "Before the rewrite")).toBe(true);
    expect(server.requests[0]).toMatchObject({ checkpoint: "checkpoint", name: "Before the rewrite", baseVersion: 1 });
  });

  it("journals and saves on pagehide / hidden without waiting for timers", async () => {
    type("leaving");
    docEl.visibilityState = "hidden";
    docEl.dispatchEvent(new Event("visibilitychange"));
    await tick(0);
    expect(server.requests).toHaveLength(1);
    expect(ctl.state.kind).toBe("saved");
  });

  it("ignores edits while paused (read-only tab, pending recovery)", async () => {
    ctl.pause();
    type("should not save");
    await tick(10_000);
    expect(server.requests).toHaveLength(0);
    expect(await store.get("doc")).toBeUndefined();
    ctl.resume();
  });

  it("never shows saved while any change is unconfirmed, across a random failure schedule", async () => {
    const modes: Mode[] = ["ok", "offline", "lost", "fail503", "applied502", "ok", "ok"];
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 300; i++) {
      if (rnd() < 0.3) server.modes.push(modes[Math.floor(rnd() * modes.length)]);
      type(`${text.slice(-40)} w${i}`);
      await tick(Math.floor(rnd() * 3000));
    }
    server.modes = [];
    await tick(120_000);
    expect(ctl.state.kind).toBe("saved");
    expect(server.source).toBe(text);
    expect(states.some((s) => s.kind === "conflict")).toBe(false);
    // Versions are contiguous: no save was applied twice.
    expect(server.history.map((h) => h.version)).toEqual(server.history.map((_, i) => i + 1));
  });
});

describe("SaveController.stop (before a delete)", () => {
  it("waits for a save on its way, then neither journals nor saves again, even at pagehide", async () => {
    server.modes = ["hold"];
    type("on its way");
    await tick(1600);
    expect(server.requests).toHaveLength(1);
    const stopped = ctl.stop();
    let version: number | undefined;
    void stopped.then((v) => (version = v));
    await tick(0);
    expect(version).toBeUndefined(); // still waiting for the held save
    server.held.shift()!.resolve();
    await tick(0);
    expect(version).toBe(2);
    await store.forgetDoc("doc");
    type("typed after stop");
    win.dispatchEvent(new Event("pagehide"));
    await tick(10_000);
    expect(server.requests).toHaveLength(1);
    expect(await store.listForDoc("doc")).toEqual([]);
  });

  it("restart saves what is unsaved when the delete was refused", async () => {
    type("not yet sent");
    await ctl.stop();
    expect(server.requests).toHaveLength(0);
    ctl.restart();
    await tick(0);
    expect(server.source).toBe("not yet sent");
    expect(ctl.state.kind).toBe("saved");
  });
});
