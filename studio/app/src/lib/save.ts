/**
 * Autosave with honest status. "Saved" is shown only after the server confirms the write; edits
 * made while a save is in flight keep the state at "Unsaved changes" and trigger another save.
 * Stale writes are refused by the server (base version) and surface as a conflict, never as a
 * silent overwrite. Phase C adds IndexedDB recovery underneath the same states.
 */
import { ConflictError, OfflineError, type RevisionReason, type StudioApi } from "../api/types.ts";

export type SaveState =
  | { kind: "saved"; at: string }
  | { kind: "unsaved" }
  | { kind: "saving" }
  | { kind: "offline" }
  | { kind: "failed"; message: string; retryAt: number | null }
  | { kind: "conflict"; theirs: { version: number; savedAt: string; source: string } };

export interface SaveControllerOptions {
  api: StudioApi;
  docId: string;
  version: number;
  savedAt: string;
  read: () => string;
  /** Extra save fields read at save time (e.g. a renamed slug). */
  extra?: () => { slug?: string };
  onState: (s: SaveState) => void;
  onSaved?: (r: { version: number; savedAt: string; status: string }) => void;
  debounce?: number;
  win?: Window;
}

const BACKOFF = [2_000, 5_000, 15_000, 30_000];

export class SaveController {
  state: SaveState;
  version: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inflight: Promise<boolean> | null = null;
  private editedDuringSave = false;
  private attempts = 0;
  private lastSaved: string;
  private win: Window | undefined;
  private onOnline = () => this.state.kind === "offline" && void this.save();
  private onOffline = () => {
    if (this.state.kind !== "saved") this.set({ kind: "offline" });
  };

  constructor(private o: SaveControllerOptions) {
    this.version = o.version;
    this.state = { kind: "saved", at: o.savedAt };
    this.lastSaved = o.read();
    this.win = o.win ?? (typeof window !== "undefined" ? window : undefined);
    this.win?.addEventListener("online", this.onOnline);
    this.win?.addEventListener("offline", this.onOffline);
  }

  private set(s: SaveState) {
    this.state = s;
    this.o.onState(s);
  }

  /** Call on every edit. */
  edited() {
    if (this.state.kind === "conflict") return; // the author must resolve first
    if (this.inflight) this.editedDuringSave = true;
    if (this.state.kind !== "offline") this.set({ kind: "unsaved" });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.save(), this.o.debounce ?? 1200);
  }

  get hasUnsaved() {
    return this.state.kind !== "saved";
  }

  /** Save now. Resolves true once the server has confirmed the current text. */
  async save(checkpoint?: RevisionReason): Promise<boolean> {
    clearTimeout(this.timer);
    if (this.state.kind === "conflict") return false;
    if (this.inflight) {
      this.editedDuringSave = true;
      await this.inflight;
      return this.save(checkpoint);
    }
    const source = this.o.read();
    const extra = this.o.extra?.() ?? {};
    if (source === this.lastSaved && !extra.slug && !checkpoint && this.state.kind === "saved") return true;
    this.editedDuringSave = false;
    this.set({ kind: "saving" });
    this.inflight = (async () => {
      try {
        const r = await this.o.api.saveDraft(this.o.docId, { source, baseVersion: this.version, checkpoint, ...extra });
        this.version = r.version;
        this.lastSaved = source;
        this.attempts = 0;
        this.o.onSaved?.(r);
        if (this.editedDuringSave || this.o.read() !== source) {
          this.set({ kind: "unsaved" });
          this.timer = setTimeout(() => void this.save(), 400);
          return false;
        }
        this.set({ kind: "saved", at: r.savedAt });
        return true;
      } catch (e) {
        if (e instanceof ConflictError) {
          this.set({ kind: "conflict", theirs: e.current });
        } else if (e instanceof OfflineError) {
          this.set({ kind: "offline" });
        } else {
          const wait = BACKOFF[Math.min(this.attempts, BACKOFF.length - 1)];
          this.attempts++;
          this.set({ kind: "failed", message: (e as Error).message, retryAt: Date.now() + wait });
          this.timer = setTimeout(() => void this.save(), wait);
        }
        return false;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** Resolve a conflict: keep my text (save over theirs, knowingly) or take theirs. */
  resolve(choice: "mine" | "theirs"): string | null {
    if (this.state.kind !== "conflict") return null;
    const theirs = this.state.theirs;
    this.version = theirs.version;
    if (choice === "theirs") {
      this.lastSaved = theirs.source;
      this.set({ kind: "saved", at: theirs.savedAt });
      return theirs.source;
    }
    this.set({ kind: "unsaved" });
    void this.save();
    return null;
  }

  /** For tests and the state specimen. */
  force(s: SaveState) {
    this.set(s);
  }

  destroy() {
    clearTimeout(this.timer);
    this.win?.removeEventListener("online", this.onOnline);
    this.win?.removeEventListener("offline", this.onOffline);
  }
}
