/**
 * Autosave with honest status and a local journal underneath.
 *
 * Order of operations for every edit:
 *   1. edit → journal timer (~400 ms) → IndexedDB holds the text, its base version and any
 *      unacknowledged save id;
 *   2. edit → save timer: 1.5 s after typing stops, or at most every 8 s while typing continues;
 *   3. a save first writes the text to the journal, then sends it with a fresh client save id;
 *   4. "Saved" is shown only when the server acknowledged exactly the text now in the editor. If
 *      the author typed while the request was in flight the state is "Unsaved changes" and another
 *      save follows;
 *   5. the journal entry is removed only after the server confirmed that exact text (a newer entry
 *      is re-based onto the new version instead).
 *
 * Failures:
 *   - network gone / timeout → "offline". The request may or may not have been applied, so it stays
 *     `pending` and is re-sent with the SAME save id before anything newer; the server answers a
 *     replay as success, so a lost response never becomes a false conflict or a duplicate;
 *   - 5xx, proxy errors, expired auth → "failed", retried with backoff (pending kept);
 *   - deterministic 4xx (too large, slug taken) → "failed", pending dropped (it was not applied);
 *   - 409 → "conflict": autosave stops (journaling continues) until the author resolves it.
 *
 * States:  saved ⇄ unsaved → saving → saved | unsaved | offline | failed | conflict
 *          offline | failed → (backoff timer, `online` event, Retry) → saving
 *          conflict → resolve("mine") → saving, on top of theirs | resolve("theirs") → saved
 */
import { AuthError, ConflictError, OfflineError, SaveError, type RevisionReason, type SaveResult, type ServerCopy, type StudioApi } from "../api/types.ts";
import type { LocalStore } from "./journal.ts";

export type SaveState =
  | { kind: "saved"; at: string }
  | { kind: "unsaved" }
  | { kind: "saving" }
  | { kind: "offline" }
  | { kind: "failed"; message: string; retryAt: number | null }
  | { kind: "conflict"; theirs: ServerCopy };

export interface SaveControllerOptions {
  api: Pick<StudioApi, "saveDraft">;
  /** Local journal (IndexedDB in the app, memory in tests). */
  store?: LocalStore;
  docId: string;
  version: number;
  savedAt: string;
  /** This tab's id (server-side autosave coalescing is per tab). */
  clientId?: string;
  read: () => string;
  /** The text the server holds at `version`. Defaults to read() at construction. */
  serverSource?: string;
  /** Extra save fields read at save time (e.g. a renamed slug). */
  extra?: () => { slug?: string };
  onState: (s: SaveState) => void;
  onSaved?: (r: SaveResult & { source: string }) => void;
  /** Idle time before saving (ms). Default 1500. */
  debounce?: number;
  /** Longest an edit waits while typing continues (ms). Default 8000. */
  maxWait?: number;
  /** Journal debounce (ms). Default 400. */
  journalDelay?: number;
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

export class SaveController {
  state: SaveState;
  version: number;
  /** The text the server holds at `version`. */
  lastSaved: string;
  private pending: Pending | null = null;
  private inflight: Promise<boolean> | null = null;
  private editedDuringSave = false;
  private attempts = 0;
  private paused = false;
  private destroyed = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private maxTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private journalTimer: ReturnType<typeof setTimeout> | undefined;
  private journalChain: Promise<unknown> = Promise.resolve();
  private win: SaveControllerOptions["win"];
  private doc: SaveControllerOptions["doc"];
  private now: () => number;
  private newId: () => string;

  private onOnline = () => {
    if (this.state.kind === "offline" || this.state.kind === "failed") void this.save();
  };
  private onOffline = () => {
    if (this.state.kind !== "saved" && this.state.kind !== "conflict") this.set({ kind: "offline" });
  };
  /** Tab hidden: journal now and try to save. Never relied on alone (the journal already ran). */
  private onVisibility = () => {
    if (this.doc?.visibilityState !== "hidden") return;
    this.flushLocal();
    if (this.hasUnsaved && this.state.kind !== "conflict") void this.save();
  };
  private onPageHide = () => {
    this.flushLocal();
    if (this.hasUnsaved && this.state.kind !== "conflict") void this.save();
  };

  constructor(private o: SaveControllerOptions) {
    this.version = o.version;
    this.state = { kind: "saved", at: o.savedAt };
    this.lastSaved = o.serverSource ?? o.read();
    this.now = o.now ?? Date.now;
    this.newId = o.newId ?? defaultId;
    this.win = o.win ?? (typeof window !== "undefined" ? window : undefined);
    this.doc = o.doc ?? (typeof document !== "undefined" ? document : undefined);
    this.win?.addEventListener("online", this.onOnline);
    this.win?.addEventListener("offline", this.onOffline);
    this.win?.addEventListener("pagehide", this.onPageHide);
    this.doc?.addEventListener("visibilitychange", this.onVisibility);
  }

  private set(s: SaveState) {
    this.state = s;
    if (!this.destroyed) this.o.onState(s);
  }

  get hasUnsaved() {
    return this.state.kind !== "saved" || this.pending !== null;
  }

  /** While paused (read-only tab, recovery decision pending) edits are neither journaled nor saved. */
  pause() {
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
    if (this.state.kind === "conflict") return; // journaled, but not sent until resolved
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

  private scheduleJournal() {
    clearTimeout(this.journalTimer);
    this.journalTimer = setTimeout(() => void this.journal(), this.o.journalDelay ?? 400);
  }

  /**
   * Write the current text to the journal now. Writes are serialized, so they land in call order.
   * Text equal to the server's (with nothing pending) clears the entry instead.
   */
  journal(source = this.o.read()): Promise<void> {
    clearTimeout(this.journalTimer);
    const store = this.o.store;
    if (!store || this.paused) return Promise.resolve();
    const entry = { docId: this.o.docId, baseVersion: this.version, source, updatedAt: this.now(), pendingSaveId: this.pending?.saveId ?? null };
    const same = source === this.lastSaved && !this.pending;
    const p = this.journalChain.then(() => (same ? store.clearIfSaved(this.o.docId, source).then(() => undefined) : store.put(entry)));
    this.journalChain = p.catch(() => undefined);
    return p.catch(() => undefined);
  }

  /** Start a journal write right away (pagehide, visibilitychange, leaving the document). */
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

  /**
   * Save now. Resolves true once the server has confirmed the text currently in the editor.
   * `checkpoint` keeps this save as a revision that is never coalesced or pruned.
   */
  async save(checkpoint?: RevisionReason, name?: string): Promise<boolean> {
    clearTimeout(this.idleTimer);
    clearTimeout(this.maxTimer);
    clearTimeout(this.retryTimer);
    this.idleTimer = this.maxTimer = this.retryTimer = undefined;
    if (this.paused || this.destroyed || this.state.kind === "conflict") return false;
    if (this.inflight) {
      this.editedDuringSave = true;
      await this.inflight;
      return this.save(checkpoint, name);
    }
    const source = this.o.read();
    const extra = this.o.extra?.() ?? {};
    if (!this.pending && source === this.lastSaved && !extra.slug && !checkpoint) {
      if (this.state.kind !== "saved") this.set({ kind: "saved", at: new Date(this.now()).toISOString() });
      void this.journal(source); // clears an entry equal to the saved text
      return true;
    }
    // A previous request's fate is unknown: re-send it (same id) before anything newer.
    const resend = this.pending !== null;
    const req: Pending = this.pending ?? { saveId: this.newId(), source, baseVersion: this.version, ...(checkpoint ? { checkpoint } : {}), ...(name ? { name } : {}), ...(extra.slug ? { slug: extra.slug } : {}) };
    this.pending = req;
    this.editedDuringSave = false;
    this.set({ kind: "saving" });
    // eslint-disable-next-line prefer-const
    let run!: Promise<boolean>;
    run = (async () => {
      // Journal before network: what is being sent (or newer) is on disk first.
      await this.journal(source);
      try {
        const r = await this.o.api.saveDraft(this.o.docId, { source: req.source, baseVersion: req.baseVersion, saveId: req.saveId, clientId: this.o.clientId, checkpoint: req.checkpoint, name: req.name, slug: req.slug });
        this.acked(req, r);
        if (resend) {
          // The old request is settled; now send what is in the editor.
          this.inflight = null;
          return this.save(checkpoint, name);
        }
        if (this.editedDuringSave || this.o.read() !== req.source) {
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

  private acked(req: Pending, r: SaveResult) {
    this.pending = null;
    this.version = r.version;
    this.lastSaved = req.source;
    this.attempts = 0;
    const store = this.o.store;
    if (store) {
      const p = this.journalChain.then(() => store.rebase(this.o.docId, req.source, r.version));
      this.journalChain = p.catch(() => undefined);
    }
    this.o.onSaved?.({ ...r, source: req.source });
  }

  private failed(req: Pending, e: unknown): boolean {
    if (this.destroyed) return false;
    if (e instanceof ConflictError) {
      if (e.current.saveId && e.current.saveId === req.saveId && e.current.source === req.source) {
        // The server holds this very save (its answer was lost): not a conflict.
        this.acked(req, { version: e.current.version, savedAt: e.current.savedAt, status: "changed" });
        this.set({ kind: "unsaved" });
        this.idleTimer = setTimeout(() => void this.save(), 0);
        return false;
      }
      this.pending = null; // definitely not applied
      this.set({ kind: "conflict", theirs: e.current });
      void this.journal();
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

  /** Resolve a conflict: keep my text (saved on top of theirs, which stays in history) or take theirs. */
  resolve(choice: "mine" | "theirs", show?: (theirs: string) => void): string | null {
    if (this.state.kind !== "conflict") return null;
    const theirs = this.state.theirs;
    this.version = theirs.version;
    this.lastSaved = theirs.source;
    this.pending = null;
    if (choice === "theirs") {
      show?.(theirs.source); // the editor shows their text before the status says "Saved"
      this.set({ kind: "saved", at: theirs.savedAt });
      const store = this.o.store;
      if (store) this.journalChain = this.journalChain.then(() => store.remove(this.o.docId)).catch(() => undefined);
      return theirs.source;
    }
    this.set({ kind: "unsaved" });
    void this.save("checkpoint", "Kept after a conflict");
    return null;
  }

  /** The editor now shows the server's copy (restore, publish, take-over): adopt it as saved. */
  adopt(version: number, source: string, savedAt: string) {
    this.clearTimers();
    this.version = version;
    this.lastSaved = source;
    this.pending = null;
    this.attempts = 0;
    this.set({ kind: "saved", at: savedAt });
  }

  /**
   * Recovered local text is in the editor, to be saved on top of `baseVersion` (the server's
   * current version). With a checkpoint, the save is kept as a named revision.
   */
  recovered(baseVersion: number, checkpoint?: RevisionReason, name?: string) {
    this.version = baseVersion;
    this.pending = null;
    this.paused = false;
    this.set({ kind: "unsaved" });
    void this.save(checkpoint, name);
  }

  /** For tests and the state specimen. */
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
