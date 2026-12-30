import { openTab, verifyTabs } from "./tabs";
import { createIndexedDbKeyValueStore } from "../../src/indexed-db";
import { createBrowserOwnerStore } from "../../src/owner";
import { createEncryptedSecureStorage } from "../../src/secure-storage";
import { createIndexedDbSnapshotStore } from "../../src/snapshot-store";
import { createSqlJsDriverFactory, persistNow } from "../../src/sql-js-driver";

const DATABASE = "browser-acceptance";
const NAME = "notes";
const ROWS = 32_768;
const BODY_BYTES = 4 * 1024;
const NOTE_BODY = "x".repeat(BODY_BYTES);
const store = createIndexedDbKeyValueStore(DATABASE);
const snapshots = createIndexedDbSnapshotStore({ databaseName: DATABASE });

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function verifyLegacySnapshots() {
  // Seed the historical records directly so the test does not depend on the
  // adapter using the same encryption implementation for fixtures and reads.
  const encoder = new TextEncoder();
  const image = encoder.encode("SQLite format 3\0 legacy snapshot");
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
  await store.set("keys", "simplysync-browser-master-key", key);
  const encryptedName = "legacy-encrypted";
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: "AES-GCM", iv: nonce, additionalData: encoder.encode(encryptedName),
  }, key, image);
  const magic = encoder.encode("SSSE1");
  const sealed = new Uint8Array(magic.length + nonce.length + ciphertext.byteLength);
  sealed.set(magic);
  sealed.set(nonce, magic.length);
  sealed.set(new Uint8Array(ciphertext), magic.length + nonce.length);
  await store.set("snapshots", "legacy-plaintext", image);
  await store.set("snapshots", encryptedName, sealed);

  for (const name of ["legacy-plaintext", encryptedName]) {
    const reopened = await snapshots.load(name);
    check(reopened?.length === image.length && reopened.every((byte, index) => byte === image[index]),
      `Could not read ${name}`);
    await snapshots.save(name, image);
    check((await store.get<{ version: number }>("snapshots", name))?.version === 2,
      `Did not migrate ${name}`);
    const migrated = await snapshots.load(name);
    check(migrated?.length === image.length && migrated.every((byte, index) => byte === image[index]),
      `Could not read migrated ${name}`);
  }
}

// Preload the app asset so the harness can take the browser offline before
// opening IndexedDB on the second launch.
const wasm = await fetch("/sql-wasm.wasm");
check(wasm.ok, "Could not load sql.js");
const wasmUrl = URL.createObjectURL(await wasm.blob());
const createDriver = createSqlJsDriverFactory({
  store: snapshots,
  locateFile: () => wasmUrl,
  debounceMs: 60_000,
  maxWaitMs: 60_000,
});

function armInterruption() {
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, key) {
    const request = put.call(this, value, key);
    if (this.name === "snapshots" && Array.isArray(key) && key[0] === NAME && key[1] === 2) {
      IDBObjectStore.prototype.put = put;
      const tx = this.transaction;
      let active = true;
      tx.addEventListener("complete", () => { interruption.transactionEnded = true; });
      tx.addEventListener("abort", () => { interruption.transactionEnded = true; });
      // Continuously leave a request pending so Chromium cannot commit after
      // the controller sees the flag but before it kills the process.
      const hold = () => {
        if (active) this.get(NAME).onsuccess = hold;
      };
      hold();
      interruption.started = true;
      setTimeout(() => {
        active = false;
        if (!interruption.transactionEnded) tx.abort();
      }, 30_000);
    }
    return request;
  };
}

const interruption = { started: false, transactionEnded: false };

async function seedAndInterrupt() {
  await verifyLegacySnapshots();
  const openOwner = () => createBrowserOwnerStore(
    createEncryptedSecureStorage({ databaseName: DATABASE }),
  ).loadOrCreateRecoveryKey();
  const [first, second] = await Promise.all([openOwner(), openOwner()]);
  check(first === second && first === await openOwner(), "Concurrent opens chose different owners");
  const driver = await createDriver(NAME);
  driver.exec("create table note (id integer primary key, title text, body text)");
  driver.transaction(() => {
    for (let index = 1; index <= ROWS; index++) {
      driver.exec("insert into note values (?, ?, ?)", [index, "original", NOTE_BODY]);
    }
  });
  const started = performance.now();
  await persistNow(NAME);
  const saveMs = Math.round(performance.now() - started);
  const stored = await store.readSnapshot(NAME);
  check(stored.chunks.length > 1, "Large snapshot was not split across records");
  const decoder = new TextDecoder();
  check(stored.chunks.every((chunk) => decoder.decode(chunk.subarray(0, 5)) === "SSSE1"),
    "Large snapshot contains an unencrypted chunk");
  driver.exec("update note set title = 'saved' where id = 1");
  await persistNow(NAME);
  driver.exec("update note set title = 'interrupted' where id = 1");
  armInterruption();
  void persistNow(NAME).catch(() => {
    interruption.transactionEnded = true;
  });
  return { saveMs, chunks: stored.chunks.length };
}

async function reopen() {
  check(!navigator.onLine, "Reopen must happen offline");
  const driver = await createDriver(NAME);
  const [result] = driver.select<{ rows: number; matchingBodies: number; title: string }>(
    `select count(*) as rows, sum(body = ?) as matchingBodies,
       (select title from note where id = 1) as title from note`,
    [NOTE_BODY],
  );
  check(result?.rows === ROWS && result.matchingBodies === ROWS, "Reopened snapshot lost note data");
  check(result.title === "saved", "Interrupted write replaced the committed snapshot");
  return { rows: result.rows, title: result.title };
}

Object.assign(window, { acceptance: { openTab, verifyTabs, seedAndInterrupt, interruption, reopen } });
