/**
 * One editing tab per document. Choice (documented in studio/docs/PERSISTENCE.md):
 *
 *   The first tab to open a document owns it. A second tab opening the same document becomes
 *   read-only with a "Take over" action. Taking over asks the owner to journal and save, then step
 *   down; the taker then reloads the server copy, is offered anything the owner could not save, and
 *   becomes the editor.
 *
 * Ownership is a Web Lock (`navigator.locks`, per origin) named after the document, requested with
 * `ifAvailable` and held for as long as the tab edits it. The browser grants it to exactly one tab,
 * releases it when a tab closes or crashes, and keeps it through freezing, so two tabs opening at
 * the same moment cannot both win. A read-only tab queues for the lock and hears when the owner
 * lets go. BroadcastChannel is used only to ask the owner to step down; if the owner does not
 * answer in time (frozen, hung), the taker steals the lock and the old owner is told it lost it.
 * Ownership is re-checked when a page comes back from the back/forward cache or is resumed.
 *
 * Without Web Locks (old browsers, tests), a BroadcastChannel handshake stands in: a tab that is
 * still deciding answers other tabs' "who" with its own claim, and the earlier claim wins.
 *
 * This is a courtesy layer, not the safety net: two devices, or any gap in this protocol, still
 * meet the server's optimistic concurrency (409), and each tab keeps its own journal entry, so
 * nothing is ever silently overwritten.
 */

type Msg =
  | { t: "who"; doc: string; from: string; since: number }
  | { t: "held"; doc: string; from: string; to: string }
  | { t: "claim"; doc: string; from: string; to: string; since: number }
  | { t: "take"; doc: string; from: string }
  | { t: "released"; doc: string; from: string; to?: string };

export interface ChannelLike {
  postMessage(m: unknown): void;
  addEventListener(type: "message", f: (e: MessageEvent) => void): void;
  removeEventListener(type: "message", f: (e: MessageEvent) => void): void;
  close(): void;
}

/** The part of the Web Locks API used here (injectable for tests). */
export interface LocksLike {
  request(name: string, options: { ifAvailable?: boolean; steal?: boolean; signal?: AbortSignal }, cb: (lock: unknown) => unknown): Promise<unknown>;
}

export interface TabLockOptions {
  channel?: ChannelLike | null;
  /** Web Locks; defaults to `navigator.locks`. Pass null to use the BroadcastChannel handshake. */
  locks?: LocksLike | null;
  /** For pageshow / resume re-checks; defaults to window / document. */
  win?: Pick<Window, "addEventListener" | "removeEventListener">;
  doc?: Pick<Document, "addEventListener" | "removeEventListener">;
  /** How long acquire() waits: for other tabs to answer (fallback), or for a closing owner to let go (Web Locks). */
  waitMs?: number;
  /** How long a takeover waits for the owner to release before taking the document anyway. */
  takeoverMs?: number;
  /** Called on the owner when another tab takes over: journal and save, then resolve. */
  onTakeRequested?: () => Promise<unknown>;
  /** Called on the owner after it stepped down or lost the document. */
  onLost?: () => void;
  /** Called on a read-only tab when the owner released the document. */
  onReleased?: () => void;
}

const lockName = (docId: string) => `survey-studio:doc:${docId}`;
const before = (aSince: number, aId: string, bSince: number, bId: string) => aSince < bSince || (aSince === bSince && aId < bId);

export class TabLock {
  role: "owner" | "readonly" | "idle" = "idle";
  private ch: ChannelLike | null;
  private locks: LocksLike | null;
  private listener = (e: MessageEvent) => void this.onMessage(e.data as Msg);
  private destroyed = false;
  // Web Locks state
  /** True while this tab holds the document's lock. */
  private held = false;
  private letGo: (() => void) | null = null;
  private waiting: AbortController | null = null;
  private grantedWaiters: (() => void)[] = [];
  // fallback handshake state
  private since = 0;
  private heldBy: string | null = null;
  private earlierClaim = false;
  private releasedWaiters: (() => void)[] = [];

  private onShow = (e: Event) => {
    if ((e as PageTransitionEvent).persisted) void this.recheck();
  };
  private onResume = () => void this.recheck();

  constructor(
    private docId: string,
    readonly tabId: string,
    private o: TabLockOptions = {},
  ) {
    this.ch = o.channel !== undefined ? o.channel : typeof BroadcastChannel !== "undefined" ? (new BroadcastChannel("survey-studio:tabs") as ChannelLike) : null;
    this.ch?.addEventListener("message", this.listener);
    const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LocksLike }) : undefined;
    this.locks = o.locks !== undefined ? o.locks : (nav?.locks ?? null);
    this.win()?.addEventListener("pageshow", this.onShow);
    this.doc()?.addEventListener("resume", this.onResume);
  }

  private win() {
    return this.o.win ?? (typeof window !== "undefined" ? window : undefined);
  }
  private doc() {
    return this.o.doc ?? (typeof document !== "undefined" ? document : undefined);
  }

  private post(m: Msg) {
    try {
      this.ch?.postMessage(m);
    } catch {
      /* channel closed */
    }
  }

  /** Decide whether this tab edits the document. Resolves to this tab's role. */
  async acquire(): Promise<"owner" | "readonly"> {
    if (this.locks) {
      let got = await this.requestLock({ ifAvailable: true });
      if (!got && !this.destroyed) {
        // The holder may be a tab that is closing or reloading right now: wait a moment in line
        // before settling for read-only.
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), this.o.waitMs ?? 1000);
        got = await this.requestLock({ signal: ctl.signal });
        clearTimeout(timer);
      }
      if (this.destroyed) return "readonly";
      if (got) return (this.role = "owner");
      this.role = "readonly";
      this.queue();
      return "readonly";
    }
    if (!this.ch) return (this.role = "owner");
    // Fallback handshake.
    this.heldBy = null;
    this.earlierClaim = false;
    this.role = "idle";
    this.since = Date.now();
    this.post({ t: "who", doc: this.docId, from: this.tabId, since: this.since });
    await new Promise((r) => setTimeout(r, this.o.waitMs ?? 250));
    if (this.heldBy || this.earlierClaim) return (this.role = "readonly");
    return (this.role = "owner");
  }

  /**
   * Request the lock and hold it until `letGo` is called (release, step-down) or it is stolen.
   * Resolves true once held, false if it was not available (ifAvailable) or the request was aborted.
   */
  private requestLock(options: { ifAvailable?: boolean; steal?: boolean; signal?: AbortSignal }): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let granted = false;
      this.locks!.request(lockName(this.docId), options, (lock) => {
        if (!lock || this.destroyed) return resolve(false);
        granted = true;
        this.held = true;
        this.letGo = null;
        const hold = new Promise<void>((r) => (this.letGo = r));
        resolve(true);
        return hold;
      })
        .then(() => {
          if (granted) this.held = false; // let go on purpose
        })
        .catch(() => {
          resolve(false); // aborted before it was granted
          if (!granted) return;
          // Stolen by a tab that took over without our answer (we were frozen or hung).
          this.held = false;
          this.letGo = null;
          if (this.role === "owner" && !this.destroyed) {
            this.role = "readonly";
            this.o.onLost?.();
            this.queue();
          }
        });
    });
  }

  /** As a read-only tab, wait in line for the lock; when the owner lets go, tell the view. */
  private queue() {
    if (!this.locks || this.waiting || this.held || this.destroyed) return;
    const ctl = new AbortController();
    this.waiting = ctl;
    void this.requestLock({ signal: ctl.signal }).then((got) => {
      if (this.waiting === ctl) this.waiting = null;
      if (!got) return;
      const takingOver = this.grantedWaiters.length > 0;
      for (const w of this.grantedWaiters.splice(0)) w();
      if (!takingOver && this.role === "readonly" && !this.destroyed) this.o.onReleased?.();
    });
  }

  private letLockGo() {
    this.waiting?.abort();
    this.waiting = null;
    this.letGo?.();
    this.letGo = null;
    this.held = false;
  }

  /** Take the document from its owner. Resolves when this tab owns it. */
  async takeOver(): Promise<void> {
    if (this.locks) {
      if (!this.held) {
        const granted = new Promise<void>((r) => this.grantedWaiters.push(r));
        this.queue();
        this.post({ t: "take", doc: this.docId, from: this.tabId });
        await Promise.race([granted, new Promise((r) => setTimeout(r, this.o.takeoverMs ?? 4000))]);
        this.grantedWaiters = [];
        if (!this.held) {
          // The owner did not let go in time: take the lock anyway. Its lock request rejects, so it
          // is told and steps down; the server's 409 still guards anything it sends after this.
          this.waiting?.abort();
          this.waiting = null;
          await this.requestLock({ steal: true });
        }
      }
      this.role = "owner";
      return;
    }
    if (!this.ch) {
      this.role = "owner";
      return;
    }
    const released = new Promise<void>((r) => this.releasedWaiters.push(r));
    this.post({ t: "take", doc: this.docId, from: this.tabId });
    await Promise.race([released, new Promise((r) => setTimeout(r, this.o.takeoverMs ?? 4000))]);
    this.releasedWaiters = [];
    this.heldBy = null;
    this.role = "owner";
  }

  /** After a page comes back (bfcache, freeze): make sure this tab still owns what it edits. */
  async recheck() {
    if (this.role !== "owner" || this.destroyed) return;
    if (this.locks) {
      if (!this.held) {
        this.role = "readonly";
        this.o.onLost?.();
        this.queue();
      }
      return;
    }
    if (!this.ch) return;
    this.heldBy = null;
    this.post({ t: "who", doc: this.docId, from: this.tabId, since: Number.MAX_SAFE_INTEGER });
    await new Promise((r) => setTimeout(r, this.o.waitMs ?? 250));
    if (this.heldBy && this.role === "owner") {
      this.role = "readonly";
      this.o.onLost?.();
    }
  }

  /** Step down (closing the document or the tab). */
  release() {
    if (this.role === "owner") this.post({ t: "released", doc: this.docId, from: this.tabId });
    this.letLockGo();
    this.role = "idle";
  }

  destroy() {
    this.release();
    this.destroyed = true;
    this.win()?.removeEventListener("pageshow", this.onShow);
    this.doc()?.removeEventListener("resume", this.onResume);
    this.ch?.removeEventListener("message", this.listener);
    if (this.o.channel === undefined) this.ch?.close();
    this.ch = null;
  }

  private async onMessage(m: Msg) {
    if (!m || m.doc !== this.docId || m.from === this.tabId || this.destroyed) return;
    switch (m.t) {
      case "who":
        if (this.role === "owner") this.post({ t: "held", doc: this.docId, from: this.tabId, to: m.from });
        else if (this.role === "idle" && this.since) {
          // Still deciding: answer with our own claim, so a tab that asked later learns of us.
          this.post({ t: "claim", doc: this.docId, from: this.tabId, to: m.from, since: this.since });
          if (before(m.since, m.from, this.since, this.tabId)) this.earlierClaim = true;
        }
        break;
      case "held":
        if (m.to === this.tabId) this.heldBy = m.from;
        break;
      case "claim":
        if (m.to === this.tabId && this.role === "idle" && before(m.since, m.from, this.since, this.tabId)) this.earlierClaim = true;
        break;
      case "take":
        if (this.role !== "owner") break;
        try {
          await this.o.onTakeRequested?.();
        } finally {
          this.role = "readonly";
          this.letLockGo();
          this.post({ t: "released", doc: this.docId, from: this.tabId, to: m.from });
          this.o.onLost?.();
          this.queue();
        }
        break;
      case "released":
        for (const w of this.releasedWaiters) w();
        // With Web Locks, the queued lock request says when the document is free.
        if (!this.locks && this.role === "readonly" && (!m.to || m.to !== this.tabId)) this.o.onReleased?.();
        break;
    }
  }
}
