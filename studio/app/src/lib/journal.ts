/**
 * The local journal: every edit is written here (debounced ~400 ms, and at least every ~1.5 s while
 * typing continues) BEFORE it is sent to the server, so a crash, a reload, a dead network or a dead
 * server loses at most the last moment of typing.
 *
 * One entry per (document, tab): two tabs (or a tab and its earlier self before a reload) never
 * overwrite or re-base each other's unsaved text. A tab only ever writes, re-bases or clears its
 * own entry; when a document is opened, every entry for it is considered (lib/recovery.ts). An entry
 * is removed only after the server confirmed a save of exactly that text (`clearIfSaved`, a
 * compare-and-delete in one transaction, so a newer entry is never removed by an older
 * acknowledgement), or after the author recovered or discarded it.
 *
 * Also caches the last server copy of each opened document, so a document can be opened, and its
 * journal recovered, while the API is unreachable.
 *
 * Honesty: `durable` is false when only memory is available (IndexedDB missing, blocked or
 * failing). The save controller also reports every failed write. The UI must never claim that
 * text is kept on this device unless both say it is.
 */
import type { StudioDocument } from "../api/types.ts";
import { openDb, promisify, transact } from "./idb.ts";

export interface JournalEntry {
  docId: string;
  /** The tab that wrote this entry (a fresh id per page load). */
  tabId: string;
  /** The server version these edits sit on top of. */
  baseVersion: number;
  source: string;
  /** When this text was journaled (ms since epoch, this device's clock). */
  updatedAt: number;
  /**
   * A save of this lineage that was sent but whose answer never arrived (network died, tab
   * crashed). If the server's current version carries this save id, the server already has our
   * text and the base can be advanced instead of treating it as a conflict.
   */
  pendingSaveId?: string | null;
}

export interface CachedDoc {
  id: string;
  doc: StudioDocument;
  cachedAt: number;
}

export interface LocalStore {
  /** False when only memory is available (IndexedDB missing or blocked): nothing survives a reload. */
  readonly durable: boolean;
  /** This tab's entry; without a tab id, the newest entry for the document (any tab). */
  get(docId: string, tabId?: string): Promise<JournalEntry | undefined>;
  put(entry: JournalEntry): Promise<void>;
  /** Delete this tab's entry only if it still holds exactly `source`. Resolves true if deleted. */
  clearIfSaved(docId: string, tabId: string, source: string): Promise<boolean>;
  /** Advance this tab's entry to `version` after a confirmed save, if its text is newer than that save. */
  rebase(docId: string, tabId: string, savedSource: string, version: number): Promise<void>;
  remove(docId: string, tabId: string): Promise<void>;
  /** Every entry for the document, newest first. */
  listForDoc(docId: string): Promise<JournalEntry[]>;
  list(): Promise<JournalEntry[]>;
  getDoc(id: string): Promise<CachedDoc | undefined>;
  putDoc(doc: StudioDocument): Promise<void>;
  /** Forget a document on this device (it was deleted): its cached copy and every journal entry. */
  forgetDoc(id: string): Promise<void>;
}

const newestFirst = (a: JournalEntry, b: JournalEntry) => b.updatedAt - a.updatedAt;

// ---------------------------------------------------------------- IndexedDB

const DB_NAME = "survey-studio";
/** v1: one "journal" entry per document. v2: "entries", one per (document, tab). */
const DB_VERSION = 2;
/** Tab id given to entries carried over from a v1 journal. */
export const LEGACY_TAB = "legacy";

export class IdbStore implements LocalStore {
  readonly durable = true;
  private db: Promise<IDBDatabase> | null = null;

  constructor(private factory: IDBFactory = indexedDB, private name = DB_NAME) {}

  private open(): Promise<IDBDatabase> {
    this.db ??= openDb(
      this.name,
      DB_VERSION,
      (db, oldVersion, tx) => {
        if (!db.objectStoreNames.contains("docs")) db.createObjectStore("docs", { keyPath: "id" });
        if (!db.objectStoreNames.contains("entries")) db.createObjectStore("entries", { keyPath: ["docId", "tabId"] }).createIndex("docId", "docId");
        if (oldVersion < 2 && db.objectStoreNames.contains("journal")) {
          // Carry v1 entries over (as another tab's), then drop the old store, in the upgrade transaction.
          const old = tx.objectStore("journal").getAll();
          old.onsuccess = () => {
            const entries = tx.objectStore("entries");
            for (const e of old.result as Omit<JournalEntry, "tabId">[]) entries.put({ ...e, tabId: LEGACY_TAB });
            db.deleteObjectStore("journal");
          };
        }
      },
      this.factory,
    ).catch((e) => {
      this.db = null;
      throw e;
    });
    return this.db;
  }

  private async tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => Promise<T> | T): Promise<T> {
    const db = await this.open();
    try {
      return await transact(db, store, mode, (t) => fn(t.objectStore(store)));
    } catch (e) {
      // A closed connection (another tab upgraded) is reopened once.
      if ((e as DOMException)?.name === "InvalidStateError") {
        this.db = null;
        return transact(await this.open(), store, mode, (t) => fn(t.objectStore(store)));
      }
      throw e;
    }
  }

  async get(docId: string, tabId?: string) {
    if (tabId !== undefined) return this.tx("entries", "readonly", (s) => promisify(s.get([docId, tabId])) as Promise<JournalEntry | undefined>);
    return (await this.listForDoc(docId))[0];
  }
  put(entry: JournalEntry) {
    return this.tx("entries", "readwrite", async (s) => void (await promisify(s.put(entry))));
  }
  clearIfSaved(docId: string, tabId: string, source: string) {
    return this.tx("entries", "readwrite", async (s) => {
      const cur = (await promisify(s.get([docId, tabId]))) as JournalEntry | undefined;
      if (!cur || cur.source !== source) return false;
      await promisify(s.delete([docId, tabId]));
      return true;
    });
  }
  rebase(docId: string, tabId: string, savedSource: string, version: number) {
    return this.tx("entries", "readwrite", async (s) => {
      const cur = (await promisify(s.get([docId, tabId]))) as JournalEntry | undefined;
      if (!cur || cur.baseVersion >= version) return;
      if (cur.source === savedSource) await promisify(s.delete([docId, tabId]));
      else await promisify(s.put({ ...cur, baseVersion: version, pendingSaveId: null }));
    });
  }
  remove(docId: string, tabId: string) {
    return this.tx("entries", "readwrite", async (s) => void (await promisify(s.delete([docId, tabId]))));
  }
  async listForDoc(docId: string) {
    const all = await this.tx("entries", "readonly", (s) => promisify(s.index("docId").getAll(docId)) as Promise<JournalEntry[]>);
    return all.sort(newestFirst);
  }
  list() {
    return this.tx("entries", "readonly", (s) => promisify(s.getAll()) as Promise<JournalEntry[]>);
  }
  getDoc(id: string) {
    return this.tx("docs", "readonly", (s) => promisify(s.get(id)) as Promise<CachedDoc | undefined>);
  }
  putDoc(doc: StudioDocument) {
    return this.tx("docs", "readwrite", async (s) => void (await promisify(s.put({ id: doc.id, doc, cachedAt: Date.now() } satisfies CachedDoc))));
  }
  async forgetDoc(id: string) {
    for (const e of await this.listForDoc(id)) await this.remove(id, e.tabId);
    await this.tx("docs", "readwrite", async (s) => void (await promisify(s.delete(id))));
  }
}

// ---------------------------------------------------------------- memory (tests, and no-IDB fallback)

export class MemoryStore implements LocalStore {
  readonly durable = false;
  journal = new Map<string, JournalEntry>();
  docs = new Map<string, CachedDoc>();
  private key = (docId: string, tabId: string) => `${docId}\u0000${tabId}`;
  async get(docId: string, tabId?: string) {
    const e = tabId !== undefined ? this.journal.get(this.key(docId, tabId)) : (await this.listForDoc(docId))[0];
    return e && { ...e };
  }
  async put(entry: JournalEntry) {
    this.journal.set(this.key(entry.docId, entry.tabId), { ...entry });
  }
  async clearIfSaved(docId: string, tabId: string, source: string) {
    const cur = this.journal.get(this.key(docId, tabId));
    if (!cur || cur.source !== source) return false;
    this.journal.delete(this.key(docId, tabId));
    return true;
  }
  async rebase(docId: string, tabId: string, savedSource: string, version: number) {
    const k = this.key(docId, tabId);
    const cur = this.journal.get(k);
    if (!cur || cur.baseVersion >= version) return;
    if (cur.source === savedSource) this.journal.delete(k);
    else this.journal.set(k, { ...cur, baseVersion: version, pendingSaveId: null });
  }
  async remove(docId: string, tabId: string) {
    this.journal.delete(this.key(docId, tabId));
  }
  async listForDoc(docId: string) {
    return [...this.journal.values()].filter((e) => e.docId === docId).map((e) => ({ ...e })).sort(newestFirst);
  }
  async list() {
    return [...this.journal.values()].map((e) => ({ ...e }));
  }
  async getDoc(id: string) {
    return this.docs.get(id);
  }
  async putDoc(doc: StudioDocument) {
    this.docs.set(doc.id, { id: doc.id, doc: { ...doc }, cachedAt: Date.now() });
  }
  async forgetDoc(id: string) {
    for (const [k, e] of this.journal) if (e.docId === id) this.journal.delete(k);
    this.docs.delete(id);
  }
}

/**
 * IndexedDB when it works, memory otherwise. The memory fallback has `durable === false`, and the
 * editor shows a persistent warning for it: it never pretends to keep anything on this device.
 * Also asks the browser not to evict the studio's storage under pressure (best effort).
 */
export async function localStore(): Promise<LocalStore> {
  if (typeof indexedDB === "undefined" || indexedDB === null) return new MemoryStore();
  const s = new IdbStore();
  try {
    await s.list();
  } catch {
    return new MemoryStore();
  }
  try {
    if (typeof navigator !== "undefined" && navigator.storage?.persist && !(await navigator.storage.persisted?.())) void navigator.storage.persist().catch(() => undefined);
  } catch {
    /* not supported */
  }
  return s;
}
