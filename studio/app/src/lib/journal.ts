/**
 * The local journal: every edit is written here (debounced ~400 ms) BEFORE it is sent to the
 * server, so a crash, a reload, a dead network or a dead server never loses more than the last
 * fraction of a second of typing. One entry per document. An entry is removed only after the server
 * has confirmed a save of exactly that text (`clearIfSaved`, a compare-and-delete in one
 * transaction, so a newer entry is never removed by an older acknowledgement).
 *
 * Also caches the last server copy of each opened document, so a document can be opened, and its
 * journal recovered, while the API is unreachable.
 */
import type { StudioDocument } from "../api/types.ts";
import { openDb, promisify, transact } from "./idb.ts";

export interface JournalEntry {
  docId: string;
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
  /** False when only memory is available (IndexedDB missing or blocked). */
  readonly durable: boolean;
  get(docId: string): Promise<JournalEntry | undefined>;
  put(entry: JournalEntry): Promise<void>;
  /** Delete the entry only if it still holds exactly `source`. Resolves true if deleted. */
  clearIfSaved(docId: string, source: string): Promise<boolean>;
  /** Advance an entry's base version after a confirmed save, if its text is newer than that save. */
  rebase(docId: string, savedSource: string, version: number): Promise<void>;
  remove(docId: string): Promise<void>;
  list(): Promise<JournalEntry[]>;
  getDoc(id: string): Promise<CachedDoc | undefined>;
  putDoc(doc: StudioDocument): Promise<void>;
}

// ---------------------------------------------------------------- IndexedDB

const DB_NAME = "survey-studio";
const DB_VERSION = 1;

export class IdbStore implements LocalStore {
  readonly durable = true;
  private db: Promise<IDBDatabase> | null = null;

  constructor(private factory: IDBFactory = indexedDB, private name = DB_NAME) {}

  private open(): Promise<IDBDatabase> {
    this.db ??= openDb(
      this.name,
      DB_VERSION,
      (db) => {
        if (!db.objectStoreNames.contains("journal")) db.createObjectStore("journal", { keyPath: "docId" });
        if (!db.objectStoreNames.contains("docs")) db.createObjectStore("docs", { keyPath: "id" });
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

  get(docId: string) {
    return this.tx("journal", "readonly", (s) => promisify(s.get(docId)) as Promise<JournalEntry | undefined>);
  }
  put(entry: JournalEntry) {
    return this.tx("journal", "readwrite", async (s) => void (await promisify(s.put(entry))));
  }
  clearIfSaved(docId: string, source: string) {
    return this.tx("journal", "readwrite", async (s) => {
      const cur = (await promisify(s.get(docId))) as JournalEntry | undefined;
      if (!cur || cur.source !== source) return false;
      await promisify(s.delete(docId));
      return true;
    });
  }
  rebase(docId: string, savedSource: string, version: number) {
    return this.tx("journal", "readwrite", async (s) => {
      const cur = (await promisify(s.get(docId))) as JournalEntry | undefined;
      if (!cur || cur.baseVersion >= version) return;
      if (cur.source === savedSource) await promisify(s.delete(docId));
      else await promisify(s.put({ ...cur, baseVersion: version, pendingSaveId: null }));
    });
  }
  remove(docId: string) {
    return this.tx("journal", "readwrite", async (s) => void (await promisify(s.delete(docId))));
  }
  list() {
    return this.tx("journal", "readonly", (s) => promisify(s.getAll()) as Promise<JournalEntry[]>);
  }
  getDoc(id: string) {
    return this.tx("docs", "readonly", (s) => promisify(s.get(id)) as Promise<CachedDoc | undefined>);
  }
  putDoc(doc: StudioDocument) {
    return this.tx("docs", "readwrite", async (s) => void (await promisify(s.put({ id: doc.id, doc, cachedAt: Date.now() } satisfies CachedDoc))));
  }
}

// ---------------------------------------------------------------- memory (tests, and no-IDB fallback)

export class MemoryStore implements LocalStore {
  readonly durable = false;
  journal = new Map<string, JournalEntry>();
  docs = new Map<string, CachedDoc>();
  async get(docId: string) {
    const e = this.journal.get(docId);
    return e && { ...e };
  }
  async put(entry: JournalEntry) {
    this.journal.set(entry.docId, { ...entry });
  }
  async clearIfSaved(docId: string, source: string) {
    const cur = this.journal.get(docId);
    if (!cur || cur.source !== source) return false;
    this.journal.delete(docId);
    return true;
  }
  async rebase(docId: string, savedSource: string, version: number) {
    const cur = this.journal.get(docId);
    if (!cur || cur.baseVersion >= version) return;
    if (cur.source === savedSource) this.journal.delete(docId);
    else this.journal.set(docId, { ...cur, baseVersion: version, pendingSaveId: null });
  }
  async remove(docId: string) {
    this.journal.delete(docId);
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
}

/** IndexedDB when it works, memory otherwise (and say so). */
export async function localStore(): Promise<LocalStore> {
  if (typeof indexedDB === "undefined") return new MemoryStore();
  const s = new IdbStore();
  try {
    await s.list();
    return s;
  } catch {
    return new MemoryStore();
  }
}
