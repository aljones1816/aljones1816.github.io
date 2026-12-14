/**
 * A very small IndexedDB wrapper: open with upgrade, and run one transaction as a promise that
 * settles when the transaction completes (so a resolved write is durable as far as the browser
 * promises). No library.
 */

export function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function openDb(name: string, version: number, upgrade: (db: IDBDatabase, oldVersion: number, tx: IDBTransaction) => void, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, version);
    req.onupgradeneeded = (e) => upgrade(req.result, (e as IDBVersionChangeEvent).oldVersion, req.transaction!);
    req.onsuccess = () => {
      const db = req.result;
      // Another tab upgraded the schema: close so it can proceed; we reopen on next use.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("IndexedDB upgrade blocked by another tab."));
  });
}

/**
 * Run `fn` inside one transaction. Resolves with fn's result after the transaction commits;
 * rejects if it aborts. Use only IDB requests inside fn (no unrelated awaits), as usual for IDB.
 */
export function transact<T>(db: IDBDatabase, stores: string | string[], mode: IDBTransactionMode, fn: (tx: IDBTransaction) => Promise<T> | T): Promise<T> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(stores, mode, { durability: "strict" } as IDBTransactionOptions);
    } catch (e) {
      return reject(e);
    }
    let result: T;
    let failed = false;
    tx.oncomplete = () => (failed ? undefined : resolve(result));
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
    Promise.resolve()
      .then(() => fn(tx))
      .then((r) => (result = r))
      .catch((e) => {
        failed = true;
        try {
          tx.abort();
        } catch {
          /* already finished */
        }
        reject(e);
      });
  });
}
