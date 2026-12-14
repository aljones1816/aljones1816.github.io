/**
 * One editing tab per document. Choice (documented in studio/docs/PERSISTENCE.md):
 *
 *   The first tab to open a document owns it. A second tab opening the same document becomes
 *   read-only with a "Take over" action. Taking over asks the owner (BroadcastChannel) to flush its
 *   save and step down; the taker then reloads the server copy and becomes the editor. If the owner
 *   does not answer (crashed, frozen), the taker proceeds after a timeout.
 *
 * This is a courtesy layer, not the safety net: two devices, a browser without BroadcastChannel, or
 * any race in this protocol still meet the server's optimistic concurrency (409), so nothing is
 * ever silently overwritten. Ties (two tabs opening at once) go to the lower tab id.
 */

type Msg =
  | { t: "who"; doc: string; from: string }
  | { t: "held"; doc: string; from: string; to: string }
  | { t: "take"; doc: string; from: string }
  | { t: "released"; doc: string; from: string; to?: string };

export interface ChannelLike {
  postMessage(m: unknown): void;
  addEventListener(type: "message", f: (e: MessageEvent) => void): void;
  removeEventListener(type: "message", f: (e: MessageEvent) => void): void;
  close(): void;
}

export interface TabLockOptions {
  channel?: ChannelLike | null;
  /** How long to wait for an owner to answer. */
  waitMs?: number;
  /** How long a takeover waits for the owner to release. */
  takeoverMs?: number;
  /** Called on the owner when another tab takes over: flush, then resolve. */
  onTakeRequested?: () => Promise<void>;
  /** Called on the owner after it stepped down. */
  onLost?: () => void;
  /** Called on a read-only tab when the owner released the document. */
  onReleased?: () => void;
}

export class TabLock {
  role: "owner" | "readonly" | "idle" = "idle";
  private ch: ChannelLike | null;
  private listener = (e: MessageEvent) => void this.onMessage(e.data as Msg);
  private heldBy: string | null = null;
  private rivals = new Set<string>();
  private releasedWaiters: (() => void)[] = [];

  constructor(
    private docId: string,
    readonly tabId: string,
    private o: TabLockOptions = {},
  ) {
    this.ch = o.channel !== undefined ? o.channel : typeof BroadcastChannel !== "undefined" ? (new BroadcastChannel("survey-studio:tabs") as ChannelLike) : null;
    this.ch?.addEventListener("message", this.listener);
  }

  private post(m: Msg) {
    try {
      this.ch?.postMessage(m);
    } catch {
      /* channel closed */
    }
  }

  /** Ask whether another tab edits this document. Resolves to this tab's role. */
  async acquire(): Promise<"owner" | "readonly"> {
    if (!this.ch) return (this.role = "owner");
    this.heldBy = null;
    this.rivals.clear();
    this.role = "idle";
    this.post({ t: "who", doc: this.docId, from: this.tabId });
    await new Promise((r) => setTimeout(r, this.o.waitMs ?? 250));
    if (this.heldBy) return (this.role = "readonly");
    // Two tabs asking at once: the lower id edits.
    if ([...this.rivals].some((id) => id < this.tabId)) return (this.role = "readonly");
    return (this.role = "owner");
  }

  /** Take the document from its owner. Resolves when the owner released it or did not answer. */
  async takeOver(): Promise<void> {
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

  /** Step down (closing the document or the tab). */
  release() {
    if (this.role === "owner") this.post({ t: "released", doc: this.docId, from: this.tabId });
    this.role = "idle";
  }

  destroy() {
    this.release();
    this.ch?.removeEventListener("message", this.listener);
    if (this.o.channel === undefined) this.ch?.close();
    this.ch = null;
  }

  private async onMessage(m: Msg) {
    if (!m || m.doc !== this.docId || m.from === this.tabId) return;
    switch (m.t) {
      case "who":
        if (this.role === "owner") this.post({ t: "held", doc: this.docId, from: this.tabId, to: m.from });
        else if (this.role === "idle") this.rivals.add(m.from);
        break;
      case "held":
        if (m.to === this.tabId) this.heldBy = m.from;
        break;
      case "take":
        if (this.role !== "owner") break;
        try {
          await this.o.onTakeRequested?.();
        } finally {
          this.role = "readonly";
          this.post({ t: "released", doc: this.docId, from: this.tabId, to: m.from });
          this.o.onLost?.();
        }
        break;
      case "released":
        for (const w of this.releasedWaiters) w();
        if (this.role === "readonly" && (!m.to || m.to !== this.tabId)) this.o.onReleased?.();
        break;
    }
  }
}
