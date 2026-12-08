export type BrowserStoreName = "snapshots" | "secrets" | "keys";

export interface BrowserKeyValueStore {
  get<T>(store: BrowserStoreName, key: string): Promise<T | null>;
  set(store: BrowserStoreName, key: string, value: unknown): Promise<void>;
  delete(store: BrowserStoreName, key: string): Promise<void>;
  clear(store: BrowserStoreName): Promise<void>;
  putKeyIfAbsent?(key: string, value: CryptoKey): Promise<CryptoKey>;
}

const DB_VERSION = 2;
const STORES: readonly BrowserStoreName[] = ["snapshots", "secrets", "keys"];

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, DB_VERSION);
    request.onupgradeneeded = () => {
      for (const store of STORES) {
        if (!request.result.objectStoreNames.contains(store)) {
          request.result.createObjectStore(store);
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error(`Could not open IndexedDB ${name}.`));
    request.onblocked = () => reject(new Error(`IndexedDB ${name} is blocked by another page.`));
  });
}

export function createIndexedDbKeyValueStore(name: string): IndexedDbStore {
  return {
    readSnapshot(snapshotName) {
      return transact(name, "snapshots", "readonly", (store) => {
        const header = store.get(snapshotName);
        const chunks = store.getAll(snapshotChunks(snapshotName));
        return () => ({ header: header.result, chunks: chunks.result });
      });
    },

    replaceSnapshot(snapshotName, header, chunks) {
      return transact(name, "snapshots", "readwrite", (store) => {
        store.delete(snapshotChunks(snapshotName));
        store.put(header, snapshotName);
        for (const [index, chunk] of chunks.entries()) {
          store.put(chunk, [snapshotName, index]);
        }
        return () => undefined;
      });
    },

    deleteSnapshot(snapshotName) {
      return transact(name, "snapshots", "readwrite", (store) => {
        store.delete(snapshotChunks(snapshotName));
        store.delete(snapshotName);
        return () => undefined;
      });
    },

    putKeyIfAbsent(key, value) {
      return transact(name, "keys", "readwrite", (store) => {
        const read = store.get(key);
        read.onsuccess = () => {
          if (read.result === undefined) store.add(value, key);
        };
        return () => read.result ?? value;
      });
    },


    async get<T>(store: BrowserStoreName, key: string) {
      const db = await openDatabase(name);
      try {
        return await new Promise<T | null>((resolve, reject) => {
          const request = db.transaction(store, "readonly").objectStore(store).get(key);
          request.onsuccess = () => resolve((request.result as T | undefined) ?? null);
          request.onerror = () => reject(request.error);
        });
      } finally {
        db.close();
      }
    },

    async set(store: BrowserStoreName, key: string, value: unknown) {
      const db = await openDatabase(name);
      try {
        await new Promise<void>((resolve, reject) => {
          const transaction = db.transaction(store, "readwrite");
          transaction.objectStore(store).put(value, key);
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB write aborted."));
        });
      } finally {
        db.close();
      }
    },

    async delete(store: BrowserStoreName, key: string) {
      const db = await openDatabase(name);
      try {
        await new Promise<void>((resolve, reject) => {
          const transaction = db.transaction(store, "readwrite");
          transaction.objectStore(store).delete(key);
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB delete aborted."));
        });
      } finally {
        db.close();
      }
    },

    async clear(store: BrowserStoreName) {
      const db = await openDatabase(name);
      try {
        await new Promise<void>((resolve, reject) => {
          const transaction = db.transaction(store, "readwrite");
          transaction.objectStore(store).clear();
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB clear aborted."));
        });
      } finally {
        db.close();
      }
    },
  };
}

export interface IndexedDbStore extends BrowserKeyValueStore {
  readSnapshot(name: string): Promise<{ header: unknown; chunks: Uint8Array[] }>;
  replaceSnapshot(name: string, header: unknown, chunks: readonly Uint8Array[]): Promise<void>;
  deleteSnapshot(name: string): Promise<void>;
  putKeyIfAbsent(key: string, value: CryptoKey): Promise<CryptoKey>;
}

function snapshotChunks(name: string): IDBKeyRange {
  // String keys are legacy values or manifests, while compound keys hold chunks.
  return IDBKeyRange.bound([name, 0], [name, Infinity]);
}

async function transact<T>(
  databaseName: string,
  storeName: BrowserStoreName,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => () => T,
): Promise<T> {
  const db = await openDatabase(databaseName);
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode, { durability: "strict" });
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
      try {
        const result = run(tx.objectStore(storeName));
        tx.oncomplete = () => resolve(result());
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  } finally {
    db.close();
  }
}
