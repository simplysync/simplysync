import type { ExpoSqlCipherOptions } from "./expo-deps.js";
import { createExpoSecureStorage, type ExpoSecureStoreApi } from "./secure-storage.js";

export function defaultDatabaseName(engineName: string): string {
  const safe = engineName.trim().replace(/[^a-zA-Z0-9._-]+/gu, "-");
  if (!safe) throw new Error("SimplySync database name must not be empty.");
  return safe.endsWith(".db") ? safe : `${safe}.db`;
}

// Coordinate separate dependency factories in one runtime. Queue operations,
// never key values: callers can use different SecureStore access groups.
const pending = new Map<string, Promise<void>>();

/** SecureStore-backed SQLCipher key provider: one random 32-byte key per engine. */
export function createExpoSqlCipherKeyProvider(
  secureStore: ExpoSecureStoreApi,
  options: ExpoSqlCipherOptions = {},
): (engineName: string) => Promise<string> {
  const storage = createExpoSecureStorage(secureStore, {
    keyPrefix: "simplysync.sqlcipher.",
    secureStoreOptions: options.secureStoreOptions,
  });

  const loadOrCreate = async (storageKey: string) => {
    const existing = await storage.getItem(storageKey);
    if (existing === "") throw new Error("Stored SQLCipher key is empty.");
    if (existing != null) return existing;

    const bytes = new Uint8Array(32);
    globalThis.crypto.getRandomValues(bytes);
    const generated = Array.from(
      bytes,
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    await storage.setItem(storageKey, generated);
    return generated;
  };

  return async (engineName) => {
    const storageKey = `database.${defaultDatabaseName(engineName)}`;
    const previous = pending.get(storageKey) ?? Promise.resolve();
    const result = previous.then(() => loadOrCreate(storageKey));
    const done = result.then(() => {}, () => {});
    pending.set(storageKey, done);
    try {
      return await result;
    } finally {
      if (pending.get(storageKey) === done) pending.delete(storageKey);
    }
  };
}
