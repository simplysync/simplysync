import type { AppOwner, SecureStorage } from "@simplysync/engine";
import { createMnemonic, deriveIdentity } from "@simplysync/protocol";

export interface BrowserOwnerStore {
  /** Loads a stored phrase or `sf1_` key, minting a new recovery phrase when absent. */
  loadOrCreateRecoveryKey(): Promise<string>;
  /** Validates and stores either cross-platform recovery credential form. */
  setRecoveryKey(recoveryKey: string): Promise<string>;
  /** Replaces the credential with a newly generated recovery phrase. */
  rotateRecoveryKey(): Promise<string>;
  clear(): Promise<void>;
}

export interface BrowserOwnerStoreOptions {
  readonly key?: string;
}

// Owner creation precedes the SQLite writer lock. Queue the entire read/create
// operation across tabs, including explicit changes to the same credential.
// Without Web Locks, coordinate stores in this JS context only. Never share
// results between stores: the same key may belong to different databases.
const pending = new Map<string, Promise<void>>();

async function withOwnerLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request(`simplysync-owner:${key}`, action);
  }
  const previous = pending.get(key) ?? Promise.resolve();
  const result = previous.then(action);
  const done = result.then(() => {}, () => {});
  pending.set(key, done);
  try {
    return await result;
  } finally {
    if (pending.get(key) === done) pending.delete(key);
  }
}

/**
 * Recovery-credential storage backed by the caller's encrypted SecureStorage.
 * This deliberately has no localStorage fallback.
 */
export function createBrowserOwnerStore(
  secureStorage: SecureStorage,
  options: BrowserOwnerStoreOptions = {},
): BrowserOwnerStore {
  // Retain the historical key name so upgrades find their existing mnemonic.
  const key = options.key ?? "simplysync:mnemonic";

  return {
    loadOrCreateRecoveryKey: () => withOwnerLock(key, async () => {
      const stored = await secureStorage.getItem(key);
      if (stored != null) {
        try {
          return (await deriveIdentity(stored)).recoveryKey;
        } catch (error) {
          throw new Error(
            "The stored browser recovery credential is invalid; refusing to replace its owner.",
            { cause: error },
          );
        }
      }
      const recoveryKey = createMnemonic();
      await secureStorage.setItem(key, recoveryKey);
      return recoveryKey;
    }),

    setRecoveryKey: (recoveryKey) => withOwnerLock(key, async () => {
      let normalized: string;
      try {
        normalized = (await deriveIdentity(recoveryKey)).recoveryKey;
      } catch (error) {
        throw new Error("That is not a valid SimplySync recovery key or phrase.", {
          cause: error,
        });
      }
      await secureStorage.setItem(key, normalized);
      return normalized;
    }),

    rotateRecoveryKey: () => withOwnerLock(key, async () => {
      const recoveryKey = createMnemonic();
      await secureStorage.setItem(key, recoveryKey);
      return recoveryKey;
    }),

    clear: () => withOwnerLock(key, async () => secureStorage.removeItem(key)),
  };
}

export async function deriveBrowserAppOwner(
  recoveryKey: string,
): Promise<AppOwner> {
  try {
    const identity = await deriveIdentity(recoveryKey);
    return {
      id: identity.ownerId,
      recoveryKey: identity.recoveryKey,
      mnemonic: identity.mnemonic,
      writeKey: identity.relayAuth,
    };
  } catch (error) {
    throw new Error("That is not a valid SimplySync recovery key or phrase.", {
      cause: error,
    });
  }
}
