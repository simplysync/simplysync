import { createIndexedDbKeyValueStore, type BrowserKeyValueStore } from "./indexed-db.js";

export interface SnapshotStore {
  load(name: string): Promise<Uint8Array | null>;
  save(name: string, bytes: Uint8Array): Promise<void>;
}

export interface IndexedDbSnapshotStore extends SnapshotStore {
  clear(name?: string): Promise<void>;
}

export interface IndexedDbSnapshotStoreOptions {
  readonly databaseName?: string;
  readonly store?: BrowserKeyValueStore;
  /**
   * Encrypt the snapshot at rest (default `true`). The sql.js database is the
   * owner's whole plaintext dataset, so an unencrypted IndexedDB entry is
   * readable by anything with profile-directory access — the same exposure the
   * recovery key already gets protected from by `createEncryptedSecureStorage`.
   * Default-on means an existing app gains at-rest encryption on its next
   * release with no code change: a legacy plaintext snapshot still loads, and
   * the next save rewrites it encrypted. Set `false` to keep plaintext.
   */
  readonly encrypt?: boolean;
  /** Key name in the "keys" store; defaults to the secure storage's master key. */
  readonly keyName?: string;
}

// Encrypted snapshot layout: MAGIC ‖ 12-byte nonce ‖ AES-256-GCM ciphertext.
// A SQLite file starts with "SQLite format 3\0", so the magic also tells a
// legacy plaintext snapshot apart with no version column in IndexedDB.
const MAGIC = new TextEncoder().encode("SSSE1");
const NONCE_BYTES = 12;
const CHUNK_BYTES = 4 * 1024 * 1024;

interface SnapshotManifest {
  readonly version: 2;
  readonly generation: string;
  readonly byteLength: number;
  readonly encrypted: boolean;
}

function chunkCount(byteLength: number): number {
  return Math.max(1, Math.ceil(byteLength / CHUNK_BYTES));
}

function hasMagic(bytes: Uint8Array): boolean {
  if (bytes.length < MAGIC.length + NONCE_BYTES) return false;
  for (let i = 0; i < MAGIC.length; i += 1) {
    if (bytes[i] !== MAGIC[i]) return false;
  }
  return true;
}

export function createIndexedDbSnapshotStore(
  options: IndexedDbSnapshotStoreOptions = {},
): IndexedDbSnapshotStore {
  const defaultStore = createIndexedDbKeyValueStore(options.databaseName ?? "simplysync-browser");
  const store = options.store ?? defaultStore;
  const indexedDb = options.store ? null : defaultStore;
  const encrypt = options.encrypt !== false;
  const crypto = globalThis.crypto;
  // Same non-extractable master key as createEncryptedSecureStorage, so one
  // key in the "keys" store covers both the secret and the snapshot.
  const keyName = options.keyName ?? "simplysync-browser-master-key";
  const encoder = new TextEncoder();
  let keyPromise: Promise<CryptoKey> | null = null;

  const encryptionKey = (): Promise<CryptoKey> => {
    keyPromise ??= (async () => {
      const existing = await store.get<CryptoKey>("keys", keyName);
      if (existing) return existing;

      const created = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
      if (store.putKeyIfAbsent) return store.putKeyIfAbsent(keyName, created);
      await store.set("keys", keyName, created);
      return created;
    })().catch((error) => {
      keyPromise = null;
      throw error;
    });
    return keyPromise;
  };

  function chunkContext(name: string, manifest: SnapshotManifest, index: number): string {
    return JSON.stringify(["snapshot-v2", name, manifest.generation, manifest.byteLength, index]);
  }

  async function unseal(bytes: Uint8Array<ArrayBuffer>, context: string) {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes.subarray(MAGIC.length, MAGIC.length + NONCE_BYTES),
        additionalData: encoder.encode(context),
      },
      await encryptionKey(),
      bytes.subarray(MAGIC.length + NONCE_BYTES),
    );
    return new Uint8Array(plaintext);
  }

  async function seal(bytes: Uint8Array, context: string) {
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: encoder.encode(context) },
      await encryptionKey(),
      bytes.slice(),
    );
    const sealed = new Uint8Array(MAGIC.length + NONCE_BYTES + ciphertext.byteLength);
    sealed.set(MAGIC);
    sealed.set(nonce, MAGIC.length);
    sealed.set(new Uint8Array(ciphertext), MAGIC.length + NONCE_BYTES);
    return sealed;
  }

  return {
    async load(name) {
      const { header, chunks } = indexedDb
        ? await indexedDb.readSnapshot(name)
        : { header: await store.get("snapshots", name), chunks: [] };
      if (header == null && chunks.length === 0) return null;

      // Plaintext and SSSE1 encrypted snapshots from earlier releases both used
      // a single value keyed by database name.
      if (header instanceof Uint8Array || header instanceof ArrayBuffer) {
        const bytes = header instanceof Uint8Array
          ? header.slice()
          : new Uint8Array(header);
        if (!hasMagic(bytes)) return bytes;
        try {
          return await unseal(bytes, name);
        } catch (cause) {
          throw new Error(`Could not decrypt the browser snapshot ${name}.`, { cause });
        }
      }

      const manifest = header as SnapshotManifest | null | undefined;
      if (
        manifest?.version !== 2 ||
        typeof manifest.generation !== "string" ||
        typeof manifest.encrypted !== "boolean" ||
        !Number.isSafeInteger(manifest.byteLength) ||
        manifest.byteLength < 0 ||
        chunks.length !== chunkCount(manifest.byteLength)
      ) {
        throw new Error(`Incomplete or invalid browser snapshot ${name}.`);
      }
      const bytes = new Uint8Array(manifest.byteLength);
      for (const [index, chunk] of chunks.entries()) {
        const offset = index * CHUNK_BYTES;
        const length = Math.min(CHUNK_BYTES, bytes.length - offset);
        const sealedLength = length + MAGIC.length + NONCE_BYTES + 16;
        if (
          !(chunk instanceof Uint8Array) ||
          (manifest.encrypted
            ? chunk.length !== sealedLength || !hasMagic(chunk)
            : chunk.length !== length)
        ) {
          throw new Error(`Incomplete or invalid browser snapshot ${name}.`);
        }
        try {
          bytes.set(
            manifest.encrypted ? await unseal(chunk.slice(), chunkContext(name, manifest, index)) : chunk,
            offset,
          );
        } catch (cause) {
          throw new Error(`Could not decrypt the browser snapshot ${name}.`, { cause });
        }
      }
      return bytes;
    },

    async save(name, bytes) {
      if (!indexedDb) {
        // Preserve the original custom key-value store contract.
        return store.set("snapshots", name, encrypt ? await seal(bytes, name) : bytes.slice());
      }

      const manifest: SnapshotManifest = {
        version: 2,
        generation: crypto.randomUUID(),
        byteLength: bytes.length,
        encrypted: encrypt,
      };
      const chunks: Uint8Array[] = [];
      for (let index = 0; index < chunkCount(bytes.length); index += 1) {
        const chunk = bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
        chunks.push(encrypt ? await seal(chunk, chunkContext(name, manifest, index)) : chunk.slice());
      }
      // Encryption runs before opening the write transaction. An abort leaves
      // the previous manifest and all of its chunks intact.
      await indexedDb.replaceSnapshot(name, manifest, chunks);
    },

    clear(name) {
      if (name === undefined) return store.clear("snapshots");
      return indexedDb?.deleteSnapshot(name) ?? store.delete("snapshots", name);
    },
  };
}
