import { describe, expect, test } from "bun:test";
import type { SecureStorage } from "@simplysync/engine";
import { createMnemonic } from "@simplysync/protocol";
import type {
  BrowserKeyValueStore,
  BrowserStoreName,
} from "../src/indexed-db";
import {
  createBrowserOwnerStore,
  deriveBrowserAppOwner,
} from "../src/owner";
import { createEncryptedSecureStorage } from "../src/secure-storage";
import { createIndexedDbSnapshotStore } from "../src/snapshot-store";
import {
  closeSqlJsDatabases,
  createSqlJsDriverFactory,
  persistNow,
} from "../src/sql-js-driver";
import { acquireWriterLock } from "../src/writer-lock";

class MemoryStore implements BrowserKeyValueStore {
  readonly values = new Map<string, unknown>();

  private id(store: BrowserStoreName, key: string): string {
    return `${store}:${key}`;
  }

  async get<T>(store: BrowserStoreName, key: string): Promise<T | null> {
    return (this.values.get(this.id(store, key)) as T | undefined) ?? null;
  }

  async set(store: BrowserStoreName, key: string, value: unknown): Promise<void> {
    this.values.set(this.id(store, key), structuredClone(value));
  }

  async delete(store: BrowserStoreName, key: string): Promise<void> {
    this.values.delete(this.id(store, key));
  }

  async clear(store: BrowserStoreName): Promise<void> {
    for (const key of this.values.keys()) {
      if (key.startsWith(`${store}:`)) this.values.delete(key);
    }
  }
}

class FakeLockManager {
  private held = false;

  request(
    _name: string,
    _options: { mode: "exclusive"; ifAvailable: true },
    callback: (lock: unknown | null) => Promise<void>,
  ): Promise<void> {
    if (this.held) return callback(null);
    this.held = true;
    return callback({}).finally(() => {
      this.held = false;
    });
  }
}

function memorySecureStorage(): SecureStorage & {
  readonly values: Map<string, string>;
} {
  const values = new Map<string, string>();
  return {
    values,
    async getItem(key) {
      return values.get(key) ?? null;
    },
    async setItem(key, value) {
      values.set(key, value);
    },
    async removeItem(key) {
      values.delete(key);
    },
  };
}

describe("browser owner recovery", () => {
  test("creates a stable recovery phrase and derives an app owner", async () => {
    const secureStorage = memorySecureStorage();
    const ownerStore = createBrowserOwnerStore(secureStorage);

    const first = await ownerStore.loadOrCreateRecoveryKey();
    const second = await ownerStore.loadOrCreateRecoveryKey();
    // A new owner gets the human format; `sf1_` stays readable (next test) but
    // is no longer what a browser app hands its user to write down.
    expect(first.split(" ")).toHaveLength(12);
    expect(second).toBe(first);

    const owner = await deriveBrowserAppOwner(first);
    expect(owner.recoveryKey).toBe(first);
    expect(owner.id.length).toBeGreaterThan(0);
    expect(owner.writeKey.length).toBeGreaterThan(0);
  });

  test("simultaneous first opens agree on the persisted owner", async () => {
    const storage = memorySecureStorage();
    const [first, second] = await Promise.all([
      createBrowserOwnerStore(storage).loadOrCreateRecoveryKey(),
      createBrowserOwnerStore(storage).loadOrCreateRecoveryKey(),
    ]);
    expect(first === second).toBe(true);
    expect(storage.values.get("simplysync:mnemonic") === first).toBe(true);
  });

  test("an empty stored credential is preserved and a later restore can proceed", async () => {
    const storage = memorySecureStorage();
    const store = createBrowserOwnerStore(storage);
    await storage.setItem("simplysync:mnemonic", "");
    await expect(store.loadOrCreateRecoveryKey()).rejects.toThrow("refusing to replace");
    expect(storage.values.get("simplysync:mnemonic")).toBe("");
    const phrase = createMnemonic();
    await store.setRecoveryKey(phrase);
    expect(await store.loadOrCreateRecoveryKey()).toBe(phrase);
  });

  test("accepts both recovery forms and never replaces invalid stored data", async () => {
    const secureStorage = memorySecureStorage();
    const ownerStore = createBrowserOwnerStore(secureStorage, {
      key: "test:recovery",
    });
    const phrase = createMnemonic();

    expect(await ownerStore.setRecoveryKey(phrase)).toBe(phrase);
    expect((await deriveBrowserAppOwner(phrase)).mnemonic).toBe(phrase);

    await secureStorage.setItem("test:recovery", "corrupted owner credential");
    await expect(ownerStore.loadOrCreateRecoveryKey()).rejects.toThrow(
      "refusing to replace its owner",
    );
    expect(await secureStorage.getItem("test:recovery")).toBe(
      "corrupted owner credential",
    );
  });
});

describe("encrypted browser storage", () => {
  test("round-trips without storing plaintext", async () => {
    const store = new MemoryStore();
    const secure = createEncryptedSecureStorage({ store });

    await secure.setItem("finance:mnemonic", "secret recovery words");

    expect(await secure.getItem("finance:mnemonic")).toBe("secret recovery words");
    expect(JSON.stringify(store.values.get("secrets:finance:mnemonic"))).not.toContain(
      "secret recovery words",
    );

    await secure.removeItem("finance:mnemonic");
    expect(await secure.getItem("finance:mnemonic")).toBeNull();
  });
});

describe("snapshot-backed sql.js", () => {
  test("persists committed writes and rolls back failed transactions", async () => {
    const backing = new MemoryStore();
    const snapshots = createIndexedDbSnapshotStore({ store: backing });
    const createDriver = createSqlJsDriverFactory({
      store: snapshots,
      debounceMs: 0,
      writerLock: "disabled",
    });
    const first = await createDriver("finance-test");

    first.exec("create table entry (id text primary key, amount integer not null)");
    first.exec("insert into entry values (?, ?)", ["one", 100]);
    expect(() =>
      first.transaction(() => {
        first.exec("insert into entry values (?, ?)", ["two", 200]);
        throw new Error("stop");
      }),
    ).toThrow("stop");
    await persistNow("finance-test");
    await closeSqlJsDatabases("finance-test");

    const reopened = await createDriver("finance-test");
    expect(reopened.select("select * from entry order by id")).toEqual([
      { id: "one", amount: 100 },
    ]);
    await closeSqlJsDatabases("finance-test");
  });

  test("forces a persist under a continuous write stream (max-wait ceiling)", async () => {
    // A long debounce that, on its own, would never fire while writes keep
    // coming — so any save proves the max-wait ceiling forced one, i.e. a burst
    // of writes can't be starved out of durable storage indefinitely.
    let saves = 0;
    const store = {
      load: async () => null,
      save: async () => {
        saves += 1;
      },
    };
    const createDriver = createSqlJsDriverFactory({
      store,
      debounceMs: 1000,
      maxWaitMs: 40,
      writerLock: "disabled",
    });
    const d = await createDriver("maxwait-test");
    d.exec("create table t (id integer primary key)");
    const start = Date.now();
    let i = 0;
    while (Date.now() - start < 160) {
      d.exec("insert into t values (?)", [i]);
      i += 1;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(saves).toBeGreaterThan(0);
    await closeSqlJsDatabases("maxwait-test");
  });

  test("reports quota failures and retains memory and the writer lock until retry commits", async () => {
    const backing = new MemoryStore();
    const snapshots = createIndexedDbSnapshotStore({ store: backing });
    let fail = false;
    let released = false;
    const statuses: string[] = [];
    const errors: unknown[] = [];
    const createDriver = createSqlJsDriverFactory({
      store: {
        load: snapshots.load,
        async save(name, bytes) {
          if (fail) throw new DOMException("storage full", "QuotaExceededError");
          await snapshots.save(name, bytes);
        },
      },
      debounceMs: 60_000,
      acquireWriterLock: async () => ({
        acquired: true,
        release: async () => { released = true; },
      }),
      onPersistenceStateChange: ({ status }) => statuses.push(status),
      onPersistError: (error) => errors.push(error),
    });
    const name = "quota-retry-test";
    const d = await createDriver(name);
    d.exec("create table t (id integer primary key)");
    await persistNow(name);
    const baseline = await snapshots.load(name);
    d.transaction(() => d.exec("insert into t values (1)"));
    fail = true;

    await expect(closeSqlJsDatabases(name)).rejects.toThrow("storage full");
    expect(released).toBe(false);
    expect(await snapshots.load(name)).toEqual(baseline);
    expect(d.select("select * from t")).toEqual([{ id: 1 }]);
    expect(statuses).toEqual(["saving", "saved", "saving", "failed"]);
    expect(errors).toHaveLength(1);

    fail = false;
    await persistNow(name);
    await closeSqlJsDatabases(name);
    expect(released).toBe(true);
    expect(statuses.slice(-2)).toEqual(["saving", "saved"]);

    const reopened = await createDriver(name);
    expect(reopened.select("select * from t")).toEqual([{ id: 1 }]);
    await closeSqlJsDatabases(name);
  });

  test("waits for newer edits after coalescing overlapping flushes", async () => {
    const name = "concurrent-flush-test";
    const statuses: string[] = [];
    let startSave!: () => void;
    let finishSave!: () => void;
    const started = new Promise<void>((resolve) => { startSave = resolve; });
    const finish = new Promise<void>((resolve) => { finishSave = resolve; });
    let saves = 0;
    const open = createSqlJsDriverFactory({
      store: {
        load: async () => null,
        async save() {
          if (++saves === 1) {
            startSave();
            await finish;
          }
        },
      },
      writerLock: "disabled",
      debounceMs: 60_000,
      onPersistenceStateChange: ({ status }) => statuses.push(status),
    });
    const d = await open(name);
    d.exec("create table t (id integer primary key)");
    const first = persistNow(name);
    await started;
    d.exec("insert into t values (1)");
    const second = persistNow(name);
    expect(statuses).toEqual(["saving"]);
    finishSave();
    await Promise.all([first, second]);
    expect(saves).toBe(2);
    expect(statuses).toEqual(["saving", "saved"]);
    await closeSqlJsDatabases(name);
  });

  test("keeps raw drivers exclusive without an engine to apply local events", async () => {
    const backing = new MemoryStore();
    const snapshots = createIndexedDbSnapshotStore({ store: backing });
    const createDriver = createSqlJsDriverFactory({
      store: snapshots,
      acquireWriterLock: async () => ({ acquired: false, reason: "held" }),
    });

    await expect(createDriver("locked-finance")).rejects.toThrow(
      "another tab or window",
    );
  });
});

describe("single-writer lock", () => {
  test("rejects a second writer until the first releases", async () => {
    const manager = new FakeLockManager();
    const first = await acquireWriterLock("finance", manager);
    expect(first.acquired).toBe(true);
    expect(await acquireWriterLock("finance", manager)).toEqual({
      acquired: false,
      reason: "held",
    });

    if (first.acquired) await first.release();
    const third = await acquireWriterLock("finance", manager);
    expect(third.acquired).toBe(true);
    if (third.acquired) await third.release();
  });
});
