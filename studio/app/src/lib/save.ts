/**
 * Autosave with honest status and a local journal underneath.
 *
 * Order of operations for every edit:
 *   1. edit → journal: written at once after a pause, then at most every ~1.5 s while typing
 *      continues, and ~400 ms after typing stops. IndexedDB holds the text, its base version and any
 *      unacknowledged save id, under this tab's own key (lib/journal.ts);
 *   2. edit → save timer: 1.5 s after typing stops, or at most every 8 s while typing continues;
 *   3. a save first writes the text to the journal, then sends it with a fresh client save id;
 *   4. "Saved" is shown only when the server acknowledged exactly the text now in the editor AND the
 *      slug now in the field. If the author typed while the request was in flight the state is
 *      "Unsaved changes" and another save follows;
 *   5. the journal entry is removed only after the server confirmed that exact text (a newer entry
 *      is re-based onto the new version instead).
 *
 * The journal's own health is part of the status: a failed write (quota, IndexedDB error) marks
 * every state with `local: "failing"`, and `localHealth` is "memory" when the store cannot survive a
 * reload. The UI must not say "kept on this device" unless `localHealth === "ok"`.
 *
 * Failures:
 *   - network gone / timeout → "offline". The request may or may not have been applied, so it stays
 *     `pending` and is re-sent with the SAME save id before anything newer; the server answers a
 *     replay as success, so a lost response never becomes a false conflict or a duplicate;
 *   - 5xx, proxy errors, expired auth, an unreadable 2xx → "failed", retried with backoff (pending kept);
 *   - deterministic 4xx (too large) → "failed", pending dropped (it was not applied);
 *   - a refused slug (taken, invalid) → the slug is reported to the field and the text is saved
 *     without it, so a half-typed or taken slug never holds the prose hostage;
 *   - 409 → "conflict": autosave stops (journaling continues) until the author resolves it. A 409
 *     whose server copy is exactly the text being saved is not a conflict.
 *
 * States:  saved ⇄ unsaved → saving → saved | unsaved | offline | failed | conflict
 *          offline | failed → (backoff timer, `online` event, Retry) → saving
 *          conflict → resolve("mine") → saving, on top of theirs
 *                   → resolve("theirs") → saving (mine kept as a named revision) → saved
 */
import { AuthError, ConflictError, OfflineError, SaveError, type RevisionReason, type SaveRequest, type SaveResult, type ServerCopy, type StudioApi } from "../api/types.ts";
import type { JournalEntry, LocalStore } from "./journal.ts";

/** "ok": IndexedDB holds the journal. "memory": nothing survives a reload. "failing": writes are failing now. */
export type LocalHealth = "ok" | "memory" | "failing";

export type SaveState = (
  | { kind: "saved"; at: string }
  | { kind: "unsaved" }
  | { kind: "saving" }
  | { kind: "offline" }
  | { kind: "failed"; message: string; retryAt: number | null }
  | { kind: "conflict"; theirs: ServerCopy; error?: string }
) & {
  /** Present only when local journal writes are failing: this device is NOT keeping a copy. */
  local?: "failing";
};

export interface SavedInfo {
  version: number;
  savedAt: string;
  /** Unknown when the save was recognised from a 409 (the server already held this text). */
  status?: SaveResult["status"];
  source: string;
  /** The slug the server now holds (as far as this tab knows). */
  slug?: string;
}

export interface SaveControllerOptions {
  api: Pick<StudioApi, "saveDraft">;
  /** Local journal (IndexedDB in the app, memory in tests). */
  store?: LocalStore;
  docId: string;
  version: number;
  savedAt: string;
  /** This tab's id: the journal key, and server-side autosave coalescing is per tab. */
  clientId?: string;
  read: () => string;
  /** The text the server holds at `version`. Defaults to read() at construction. */
  serverSource?: string;
  /** The slug the server holds at `version`. */
  slug?: string;
  /** The slug the author wants, read at save time. Return undefined while it is not valid. */
  extra?: () => { slug?: string };
  onState: (s: SaveState) => void;
  onSaved?: (r: SavedInfo) => void;
  /** A field value the server refused (e.g. a slug that is taken). The text was saved without it. */
  onFieldError?: (field: string, message: string, value: string) => void;
  /** Idle time before saving (ms). Default 1500. */
  debounce?: number;
  /** Longest an edit waits while typing continues (ms). Default 8000. */
  maxWait?: number;
  /** Journal debounce (ms). Default 400. */
  journalDelay?: number;
  /** Longest an edit waits for the journal while typing continues (ms). Default 1500. */
  journalMaxWait?: number;
  /** Retry delays (ms) for offline / failed saves. */
  backoff?: number[];
  win?: Pick<Window, "addEventListener" | "removeEventListener">;
  doc?: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
  newId?: () => string;
  now?: () => number;
}

const BACKOFF = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];

interface Pending {
  saveId: string;
  source: string;
  baseVersion: number;
  checkpoint?: RevisionReason;
  name?: string;
  slug?: string;
}

let seq = 0;
const defaultId = () => {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return `s${Date.now().toString(36)}${(seq++).toString(36)}${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
};

/** A 2xx that is not a save result must never be taken as an acknowledgement. */
function checkResult(r: SaveResult): SaveResult {
  if (!r || !Number.isSafeInteger(r.version) || typeof r.savedAt !== "string") throw new SaveError("The studio sent an answer that could not be read.", 502);
  return r;
}

export class SaveController {
  state: SaveState;
  version: number;
  /** The text the server holds at `version`. */
  lastSaved: string;
  /** The slug the server holds (as far as this tab knows). */
  savedSlug: string | undefined;
  /** A slug the server refused; not sent again until the author changes it. */
  rejectedSlug: string | undefined;
  private health: LocalHealth;
  /** Save ids this tab (or the journal entry it recovered) sent: a head carrying one is our own text. */
  private sentIds = new Set<string>();
  private pending: Pending | null = null;
  private inflight: Promise<boolean> | null = null;
  private resolving = false;
  private editedDuringSave = false;
  private attempts = 0;
  private paused = false;
  private destroyed = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private maxTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private journalTimer: ReturnType<typeof setTimeout> | undefined;
  private lastJournalAt = -Infinity;
  private journalChain: Promise<unknown> = Promise.resolve();
  private win: SaveControllerOptions["win"];
  private doc: SaveControllerOptions["doc"];
  private now: () => number;
  private newId: () => string;
  private tabId: string;

  private onOnline = () => {
    if (this.state.kind === "offline" || this.state.kind === "failed") void this.save();
  };
  private onOffline = () => {
    if (this.state.kind !== "saved" && this.state.kind !== "conflict") this.set({ kind: "offline" });
  };
  /** Tab hidden (on iOS often the last event a page gets): journal now and send what is unsaved. */
  private onVisibility = () => {
    if (this.doc?.visibilityState !== "hidden") return;
    this.flushLocal();
    if (this.hasUnsaved && this.state.kind !== "conflict") void this.save(undefined, undefined, { urgent: true });
  };
  private onPageHide = () => {
    this.flushLocal();
    if (this.hasUnsaved && this.state.kind !== "conflict") void this.save(undefined, undefined, { urgent: true });
  };

  constructor(private o: SaveControllerOptions) {
    this.version = o.version;
    this.lastSaved = o.serverSource ?? o.read();
    this.savedSlug = o.slug;
    this.now = o.now ?? Date.now;
    this.newId = o.newId ?? defaultId;
    this.tabId = o.clientId ?? "tab";
    this.health = o.store?.durable ? "ok" : "memory";
    this.state = { kind: "saved", at: o.savedAt };
    this.win = o.win ?? (typeof window !== "undefined" ? window : undefined);
    this.doc = o.doc ?? (typeof document !== "undefined" ? document : undefined);
    this.win?.addEventListener("online", this.onOnline);
    this.win?.addEventListener("offline", this.onOffline);
    this.win?.addEventListener("pagehide", this.onPageHide);
    this.doc?.addEventListener("visibilitychange", this.onVisibility);
  }

  private set(s: SaveState) {
    const { local: _drop, ...base } = s;
    this.state = (this.health === "failing" ? { ...base, local: "failing" } : base) as SaveState;
    if (!this.destroyed) this.o.onState(this.state);
  }

  /** Whether this device holds a copy of unsaved text that survives a reload. */
  get localHealth(): LocalHealth {
    return this.health;
  }

  private setHealth(h: LocalHealth) {
    if (h === this.health) return;
    this.health = h;
    this.set(this.state); // re-announce the state with (or without) the warning
  }

  /** The slug to send now: the wanted one, if valid, new, and not already refused. */
  private wantSlug(): string | undefined {
    const s = this.o.extra?.().slug;
    return s !== undefined && s !== this.savedSlug && s !== this.rejectedSlug ? s : undefined;
  }

  get hasUnsaved() {
    return this.state.kind !== "saved" || this.pending !== null || this.wantSlug() !== undefined;
  }

  /**
   * While paused (read-only tab, recovery decision pending) edits are neither journaled nor saved.
   * Whatever is in the editor is journaled first: pausing never drops a scheduled journal write.
   */
  pause() {
    if (!this.paused && !this.destroyed) this.flushLocal();
    this.paused = true;
    this.clearTimers();
  }
  resume() {
    this.paused = false;
  }
  get isPaused() {
    return this.paused;
  }

  /** Call on every edit. */
  edited() {
    if (this.paused || this.destroyed) return;
    this.scheduleJournal();
    if (this.state.kind === "conflict" || this.resolving) return; // journaled, but not sent until resolved
    if (this.inflight) this.editedDuringSave = true;
    if (this.state.kind !== "offline" && this.state.kind !== "failed") this.set({ kind: "unsaved" });
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.save(), this.o.debounce ?? 1500);
    this.maxTimer ??= setTimeout(() => {
      this.maxTimer = undefined;
      void this.save();
    }, this.o.maxWait ?? 8000);
  }

  // ---------------- journal ----------------

  /** Journal at once if the last write is older than the max-wait (first edit after a pause, steady typing), and again when typing stops. */
  private scheduleJournal() {
    if (this.now() - this.lastJournalAt >= (this.o.journalMaxWait ?? 1500)) void this.journal();
    clearTimeout(this.journalTimer);
    this.journalTimer = setTimeout(() => void this.journal(), this.o.journalDelay ?? 400);
  }

  /**
   * Write the current text to this tab's journal entry now. Writes are serialized, so they land in
   * call order. Text equal to the server's (with nothing pending) clears the entry instead. Never
   * rejects; a failure is reported through the save state (`local: "failing"`).
   */
  journal(source = this.o.read()): Promise<void> {
    clearTimeout(this.journalTimer);
    this.journalTimer = undefined;
    this.lastJournalAt = this.now();
    const store = this.o.store;
    if (!store || this.paused) return Promise.resolve();
    const entry: JournalEntry = { docId: this.o.docId, tabId: this.tabId, baseVersion: this.version, source, updatedAt: this.now(), pendingSaveId: this.pending?.saveId ?? null };
    const same = source === this.lastSaved && !this.pending;
    const p = this.journalChain.then(() => (same ? store.clearIfSaved(this.o.docId, this.tabId, source).then(() => undefined) : store.put(entry)));
    const done = p.then(
      () => this.setHealth(store.durable ? "ok" : "memory"),
      () => this.setHealth("failing"),
    );
    this.journalChain = done;
    return done;
  }

  /** Start a journal write right away (pagehide, visibilitychange, pausing, leaving the document). */
  flushLocal() {
    if (this.paused || this.destroyed) return;
    void this.journal();
  }

  /** Resolves when every journal write started so far has finished. */
  settled(): Promise<void> {
    return this.journalChain.then(() => undefined);
  }

  // ---------------- network ----------------

  private clearTimers() {
    clearTimeout(this.idleTimer);
    clearTimeout(this.maxTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.journalTimer);
    this.idleTimer = this.maxTimer = this.retryTimer = this.journalTimer = undefined;
  }

  private request(req: Pending): SaveRequest {
    return { source: req.source, baseVersion: req.baseVersion, saveId: req.saveId, clientId: this.o.clientId, checkpoint: req.checkpoint, name: req.name, slug: req.slug };
  }

  /**
   * Save now. Resolves true once the server has confirmed the text currently in the editor.
   * `checkpoint` keeps this save as a revision that is never coalesced or pruned. `urgent` (the
   * page is going away) sends without waiting for the journal write, with fetch keepalive.
   */
  async save(checkpoint?: RevisionReason, name?: string, opts: { urgent?: boolean } = {}): Promise<boolean> {
    clearTimeout(this.idleTimer);
    clearTimeout(this.maxTimer);
    clearTimeout(this.retryTimer);
    this.idleTimer = this.maxTimer = this.retryTimer = undefined;
    if (this.paused || this.destroyed || this.state.kind === "conflict" || this.resolving) return false;
    if (this.inflight) {
      this.editedDuringSave = true;
      await this.inflight;
      return this.save(checkpoint, name);
    }
    const source = this.o.read();
    const slug = this.wantSlug();
    if (!this.pending && source === this.lastSaved && slug === undefined && !checkpoint) {
      if (this.state.kind !== "saved") this.set({ kind: "saved", at: new Date(this.now()).toISOString() });
      void this.journal(source); // clears an entry equal to the saved text
      return true;
    }
    // A previous request's fate is unknown: re-send it (same id) before anything newer.
    const resend = this.pending !== null;
    const req: Pending = this.pending ?? { saveId: this.newId(), source, baseVersion: this.version, ...(checkpoint ? { checkpoint } : {}), ...(name ? { name } : {}), ...(slug !== undefined ? { slug } : {}) };
    this.pending = req;
    this.sentIds.add(req.saveId);
    this.editedDuringSave = false;
    this.set({ kind: "saving" });
    // eslint-disable-next-line prefer-const
    let run!: Promise<boolean>;
    run = (async () => {
      // Journal before network: what is being sent (or newer) is on disk first. When the page is
      // going away there is no time to wait: both start now.
      const journaled = this.journal(source);
      if (!opts.urgent) await journaled;
      try {
        const r = checkResult(await this.o.api.saveDraft(this.o.docId, this.request(req), opts.urgent ? { urgent: true } : undefined));
        this.acked(req, r);
        if (resend) {
          // The old request is settled; now send what is in the editor.
          this.inflight = null;
          return this.save(checkpoint, name);
        }
        if (this.editedDuringSave || this.o.read() !== req.source || this.wantSlug() !== undefined) {
          this.set({ kind: "unsaved" });
          this.idleTimer = setTimeout(() => void this.save(), 300);
          return false;
        }
        this.set({ kind: "saved", at: r.savedAt });
        return true;
      } catch (e) {
        return this.failed(req, e);
      } finally {
        if (this.inflight === run) this.inflight = null;
      }
    })();
    this.inflight = run;
    return run;
  }

  private settle(source: string, version: number) {
    this.pending = null;
    this.version = version;
    this.lastSaved = source;
    this.attempts = 0;
    const store = this.o.store;
    if (store) {
      const p = this.journalChain.then(() => store.rebase(this.o.docId, this.tabId, source, version));
      this.journalChain = p.catch(() => undefined);
    }
  }

  private acked(req: Pending, r: SaveResult) {
    this.settle(req.source, r.version);
    if (req.slug !== undefined) this.savedSlug = req.slug;
    this.o.onSaved?.({ ...r, source: req.source, slug: this.savedSlug });
  }

  private failed(req: Pending, e: unknown): boolean {
    if (this.destroyed) return false;
    if (e instanceof ConflictError) {
      const cur = e.current;
      const ours = !!cur.saveId && cur.saveId === req.saveId;
      if (cur.source === req.source && (ours || (!req.checkpoint && req.slug === undefined))) {
        // The server already holds exactly this text: our own save whose answer was lost, or the
        // same words saved by another tab or kept by a publish. Not a conflict.
        this.settle(req.source, cur.version);
        if (ours && req.slug !== undefined) this.savedSlug = req.slug;
        this.o.onSaved?.({ version: cur.version, savedAt: cur.savedAt, source: req.source, slug: this.savedSlug });
        this.set({ kind: "unsaved" });
        this.idleTimer = setTimeout(() => void this.save(), 0);
        return false;
      }
      if (cur.saveId && this.sentIds.has(cur.saveId)) {
        // The server's head is an earlier save of ours (sent before a reload or crash, or by the
        // keepalive request at pagehide) and nobody saved after it: our text descends from it, so
        // this is not a conflict. Send the current text on top.
        this.settle(cur.source, cur.version);
        this.o.onSaved?.({ version: cur.version, savedAt: cur.savedAt, source: cur.source, slug: this.savedSlug });
        this.set({ kind: "unsaved" });
        this.idleTimer = setTimeout(() => void this.save(req.checkpoint, req.name), 0);
        return false;
      }
      if (cur.source === req.source) {
        // Same text, but this save also carried a rename or a named version: send it again on the new base.
        this.settle(req.source, cur.version);
        this.set({ kind: "unsaved" });
        this.idleTimer = setTimeout(() => void this.save(req.checkpoint, req.name), 0);
        return false;
      }
      this.pending = null; // definitely not applied
      this.set({ kind: "conflict", theirs: cur });
      void this.journal();
      return false;
    }
    if (e instanceof SaveError && e.definitive && e.field === "slug" && req.slug !== undefined) {
      // The slug was refused (taken, invalid): report it to the field and save the text without it.
      this.pending = null;
      this.rejectedSlug = req.slug;
      this.o.onFieldError?.("slug", e.message, req.slug);
      this.set({ kind: "unsaved" });
      this.idleTimer = setTimeout(() => void this.save(req.checkpoint, req.name), 0);
      return false;
    }
    if (e instanceof SaveError && e.definitive) this.pending = null;
    const delays = this.o.backoff ?? BACKOFF;
    const wait = delays[Math.min(this.attempts, delays.length - 1)];
    this.attempts++;
    if (e instanceof OfflineError) this.set({ kind: "offline" });
    else this.set({ kind: "failed", message: e instanceof AuthError ? e.message : (e as Error).message, retryAt: this.now() + wait });
    this.retryTimer = setTimeout(() => void this.save(), wait);
    return false;
  }

  /**
   * Resolve a conflict.
   *   "mine":   save this tab's text on top of theirs as a named version; theirs stays in history
   *             (the server keeps the revision it showed as "the other version" for good).
   *   "theirs": first save this tab's text on top of theirs as a named version ("Set aside in a
   *             conflict"), then save theirs on top of that, and only then show theirs. Both stay in
   *             history; nothing typed here is dropped. `show` puts their text in the editor.
   * Resolves true when the server holds the chosen text.
   */
  async resolve(choice: "mine" | "theirs", show?: (theirs: string) => void): Promise<boolean> {
    if (this.state.kind !== "conflict" || this.resolving) return false;
    const theirs = this.state.theirs;
    this.pending = null;
    if (choice === "mine") {
      this.version = theirs.version;
      this.lastSaved = theirs.source;
      this.set({ kind: "unsaved" });
      return this.save("checkpoint", "Kept after a conflict");
    }
    const mine = this.o.read();
    this.resolving = true;
    this.clearTimers();
    this.set({ kind: "saving" });
    await this.journal(mine);
    let step = 0;
    try {
      let last: SaveResult = { version: theirs.version, savedAt: theirs.savedAt, status: "changed" };
      if (mine !== theirs.source) {
        const kept = checkResult(await this.o.api.saveDraft(this.o.docId, { source: mine, baseVersion: theirs.version, saveId: this.newId(), clientId: this.o.clientId, checkpoint: "checkpoint", name: "Set aside in a conflict" }));
        step = 1;
        this.version = kept.version;
        this.lastSaved = mine;
        last = checkResult(await this.o.api.saveDraft(this.o.docId, { source: theirs.source, baseVersion: kept.version, saveId: this.newId(), clientId: this.o.clientId, checkpoint: "checkpoint", name: "Used the other version" }));
      }
      this.resolving = false;
      this.settle(theirs.source, last.version);
      show?.(theirs.source); // the editor shows their text before the status says "Saved"
      this.set({ kind: "saved", at: last.savedAt });
      this.o.onSaved?.({ version: last.version, savedAt: last.savedAt, status: mine === theirs.source ? undefined : last.status, source: theirs.source, slug: this.savedSlug });
      // Mine is on the server now; this tab's entry (which may still hold it) can go.
      const store = this.o.store;
      if (store) this.journalChain = this.journalChain.then(() => store.remove(this.o.docId, this.tabId)).catch(() => undefined);
      return true;
    } catch (e) {
      this.resolving = false;
      if (e instanceof ConflictError) {
        this.set({ kind: "conflict", theirs: e.current });
        return false;
      }
      const why = e instanceof OfflineError ? "The studio cannot be reached." : (e as Error).message;
      if (step === 1) {
        // My text is saved (on top of theirs); switching to theirs did not happen. The editor still
        // shows mine, which is what the server holds.
        this.set({ kind: "failed", message: `Your text was saved, but switching to the other version failed: ${why}`, retryAt: null });
        return false;
      }
      this.set({ kind: "conflict", theirs, error: `Nothing changed: ${why}` });
      return false;
    }
  }

  /** The editor now shows the server's copy (restore, publish, take-over): adopt it as saved. */
  adopt(version: number, source: string, savedAt: string, slug?: string) {
    this.clearTimers();
    this.version = version;
    this.lastSaved = source;
    if (slug !== undefined) this.savedSlug = slug;
    this.pending = null;
    this.attempts = 0;
    this.set({ kind: "saved", at: savedAt });
  }

  /**
   * Recovered local text is in the editor, to be saved on top of `baseVersion` (the server's
   * current version). With a checkpoint, the save is kept as a named revision.
   */
  recovered(baseVersion: number, checkpoint?: RevisionReason, name?: string, priorSaveId?: string | null) {
    if (priorSaveId) this.sentIds.add(priorSaveId);
    this.version = baseVersion;
    this.pending = null;
    this.paused = false;
    this.set({ kind: "unsaved" });
    return this.save(checkpoint, name);
  }

  /** For tests and the state specimen. */
  /**
   * Stop saving for good (the document is about to be deleted): no more journal writes or saves,
   * not even at pagehide. Resolves once any save already on its way has been answered, so the
   * server's version is final, and returns it.
   */
  async stop(): Promise<number> {
    this.paused = true;
    this.clearTimers();
    while (this.inflight) await this.inflight.catch(() => false);
    this.clearTimers();
    await this.settled();
    return this.version;
  }

  /** Undo `stop` (the delete was refused): save whatever is unsaved. */
  restart() {
    this.paused = false;
    if (this.hasUnsaved) void this.save();
  }

  force(s: SaveState) {
    this.set(s);
  }

  destroy() {
    this.flushLocal();
    this.destroyed = true;
    this.clearTimers();
    this.win?.removeEventListener("online", this.onOnline);
    this.win?.removeEventListener("offline", this.onOffline);
    this.win?.removeEventListener("pagehide", this.onPageHide);
    this.doc?.removeEventListener("visibilitychange", this.onVisibility);
  }
}
