import { joinTabs } from "./shared-tabs.js";
import initSqlJs, {
  type BindParams,
  type Database,
  type SqlJsStatic,
} from "sql.js";
import type { SqliteDriver } from "@simplysync/engine";
import type { SnapshotStore } from "./snapshot-store.js";
import {
  acquireBrowserWriterLock,
  type BrowserWriterLockResult,
} from "./writer-lock.js";

export type WriterLockMode = "required" | "shared" | "disabled";

export type BrowserPersistenceState =
  | { readonly status: "saving" | "saved"; readonly name: string }
  | { readonly status: "failed"; readonly name: string; readonly error: unknown };

export interface SqlJsDriverOptions {
  readonly store: SnapshotStore;
  readonly locateFile?: (file: string) => string;
  readonly debounceMs?: number;
  /**
   * Ceiling on how long to wait before scheduling a save. The debounce coalesces
   * bursts, but a continuous write stream (a streaming AI reply, a bulk import,
   * a multi-page pull) shorter than `debounceMs` between writes would otherwise
   * starve the persist indefinitely. Once the oldest un-persisted write is this
   * old, a save is scheduled even while writes continue. Default 2000ms.
   * Persistence completes asynchronously after scheduling.
   */
  readonly maxWaitMs?: number;
  readonly onPersistError?: (error: unknown) => void;
  /** Reports in-memory changes, completed saves, and failures from any flush path. */
  readonly onPersistenceStateChange?: (state: BrowserPersistenceState) => void;
  /**
   * Engines share one writer across tabs by default. Use "required" for
   * an exclusive connection. Raw drivers have no event consumer and always
   * take an exclusive lock, as do older engines without replica support.
   * Only tests and non-browser tooling should disable locking.
   */
  readonly writerLock?: WriterLockMode;
  /** Test seam for the Web Locks API. */
  readonly acquireWriterLock?: (
    name: string,
  ) => Promise<BrowserWriterLockResult>;
}

interface OpenDb {
  db: Database;
  tabs?: Awaited<ReturnType<typeof joinTabs>>;
  readonly store: SnapshotStore;
  readonly onPersistError?: SqlJsDriverOptions["onPersistError"];
  readonly onPersistenceStateChange?: SqlJsDriverOptions["onPersistenceStateChange"];
  readonly releaseWriterLock?: () => Promise<void>;
  revision: number;
  savedRevision: number;
  closing: boolean;
  inTransaction: boolean;
  transactionDirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
  firstDirtyAt?: number;
  pending?: Promise<void>;
  status?: BrowserPersistenceState["status"];
}

const registry = new Map<string, OpenDb>();
const opening = new Set<string>();
let lastOpened: string | null = null;
let sqlStaticPromise: Promise<SqlJsStatic> | null = null;
let hideFlushRegistered = false;

// Flush every open db to its snapshot store when the page is hidden or being
// unloaded, so a tab closed inside the debounce window doesn't lose the row
// (and its outbox marker) that only lived in memory. Best-effort: the browser
// may not finish an async IndexedDB write during unload — visibilitychange
// (hidden) fires earlier and more reliably than pagehide, so both are wired.
function registerHideFlush(): void {
  if (hideFlushRegistered) return;
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
    return;
  }
  hideFlushRegistered = true;
  const flush = () => {
    if (registry.size === 0) return;
    void persistNow().catch(() => undefined);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
  if (typeof addEventListener === "function") {
    addEventListener("pagehide", flush);
  }
}

export function getActiveDb(name?: string): Database | null {
  const key = name ?? lastOpened;
  return key ? (registry.get(key)?.db ?? null) : null;
}

function notify(open: OpenDb, state: BrowserPersistenceState): void {
  if (open.status === state.status && state.status !== "failed") return;
  open.status = state.status;
  try {
    open.onPersistenceStateChange?.(state);
  } catch (error) {
    console.error(error);
  }
  if (state.status === "failed") {
    try {
      open.onPersistError?.(state.error);
    } catch (error) {
      console.error(error);
    }
  }
}

function clearTimer(open: OpenDb): void {
  clearTimeout(open.timer);
  open.timer = undefined;
  open.firstDirtyAt = undefined;
}

async function flush(name: string, open: OpenDb): Promise<void> {
  if (open.inTransaction) throw new Error(`Cannot save ${name} during a transaction.`);
  if (open.tabs && !open.tabs.replica.isWriter()) return open.tabs.drain();
  const target = open.revision;
  while (open.savedRevision < target) {
    if (!open.pending) {
      clearTimer(open);
      const revision = open.revision;
      // Each flight captures the current database once. Later edits share
      // that flight and save a fresh image only if their revision is newer.
      open.pending = Promise.resolve().then(async () => {
        notify(open, { status: "saving", name });
        try {
          await open.store.save(name, open.db.export());
          open.savedRevision = revision;
          open.tabs?.saved();
          if (open.revision === revision) notify(open, { status: "saved", name });
        } catch (error) {
          notify(open, { status: "failed", name, error });
          throw error;
        } finally {
          open.pending = undefined;
        }
      });
    }
    await open.pending;
  }
}

/** Wait for all edits committed in memory at the time of this call. Safe to retry. */
export async function persistNow(name?: string): Promise<void> {
  const targets = name === undefined
    ? [...registry]
    : [...registry].filter(([key]) => key === name);
  const results = await Promise.allSettled(targets.map(([key, open]) => flush(key, open)));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** A failed close leaves the in-memory database and its writer lock available. */
export async function closeSqlJsDatabases(name?: string): Promise<void> {
  const targets = name === undefined
    ? [...registry]
    : [...registry].filter(([key]) => key === name);
  if (targets.some(([, open]) => open.closing)) {
    throw new Error("A SimplySync database is already closing.");
  }
  for (const [, open] of targets) open.closing = true;
  try {
    await persistNow(name);
  } catch (error) {
    for (const [, open] of targets) open.closing = false;
    throw error;
  }
  for (const [key, open] of targets) {
    clearTimer(open);
    open.db.close();
    registry.delete(key);
    if (lastOpened === key) lastOpened = null;
    await open.releaseWriterLock?.();
  }
}

function schedulePersist(name: string, open: OpenDb, debounceMs: number, maxWaitMs: number): void {
  open.revision += 1;
  const now = Date.now();
  open.firstDirtyAt ??= now;
  clearTimeout(open.timer);
  const delay = Math.max(0, Math.min(debounceMs, open.firstDirtyAt + maxWaitMs - now));
  open.timer = setTimeout(() => {
    clearTimer(open);
    void flush(name, open).catch(() => undefined);
  }, delay);
  notify(open, { status: "saving", name });
}

/**
 * Creates the synchronous SQLite driver required by SimplySync using sql.js.
 *
 * ponytail: this snapshots the whole database to IndexedDB after writes; move to
 * an async OPFS driver only when measured database size or write latency demands
 * an engine-wide async storage API.
 */
export function createSqlJsDriverFactory(
  options: SqlJsDriverOptions,
): (name: string, capabilities?: { readonly localReplica: true }) => Promise<SqliteDriver> {
  const debounceMs = options.debounceMs ?? 250;
  const maxWaitMs = options.maxWaitMs ?? 2000;
  const writerLock = options.writerLock ?? "shared";
  const acquireWriterLock =
    options.acquireWriterLock ?? acquireBrowserWriterLock;

  return async (name, capabilities): Promise<SqliteDriver> => {
    if (registry.has(name) || opening.has(name)) {
      throw new Error(`SimplySync database ${name} is already open in this page.`);
    }
    opening.add(name);

    let releaseWriterLock: (() => Promise<void>) | undefined;
    let open: OpenDb;
    let tabs: OpenDb["tabs"];
    try {
      if (writerLock === "shared" && capabilities?.localReplica && typeof navigator !== "undefined" &&
          navigator.locks && typeof BroadcastChannel === "function") {
        tabs = await joinTabs(name, {
          async load() {
            const bytes = await options.store.load(name);
            if (!bytes) throw new Error("Missing shared SQLite snapshot.");
            const SQL = await sqlStaticPromise!;
            return () => {
              const next = new SQL.Database(bytes);
              open.db.close();
              open.db = next;
            };
          },
          flush(force) {
            if (force) open.revision++;
            return flush(name, open);
          },
          progress(status) { notify(open, { status, name }); },
          failed(error) {
            if (open) notify(open, { status: "failed", name, error });
            else options.onPersistError?.(error);
          },
        });
        releaseWriterLock = tabs.close;
      } else if (writerLock !== "disabled") {
        const lock = await acquireWriterLock(name);
        if (!lock.acquired) {
          const detail =
            lock.reason === "held"
              ? "another tab or window is already using it"
              : "this browser does not provide the Web Locks API";
          throw new Error(`Cannot open SimplySync database ${name}: ${detail}.`);
        }
        releaseWriterLock = lock.release;
      }

      sqlStaticPromise ??= initSqlJs(
        options.locateFile ? { locateFile: options.locateFile } : undefined,
      );
      const SQL = await sqlStaticPromise;
      const prior = await options.store.load(name);
      open = {
        db: prior ? new SQL.Database(prior) : new SQL.Database(),
        store: options.store,
        tabs,
        onPersistError: options.onPersistError,
        onPersistenceStateChange: options.onPersistenceStateChange,
        releaseWriterLock,
        revision: 0,
        savedRevision: 0,
        closing: false,
        inTransaction: false,
        transactionDirty: false,
      };
      registry.set(name, open);
      lastOpened = name;
      registerHideFlush();
      if (prior) notify(open, { status: "saved", name });
    } catch (error) {
      await releaseWriterLock?.();
      throw error;
    } finally {
      opening.delete(name);
    }

    const allowWrite = () => {
      if (open.closing) throw new Error(`SimplySync database ${name} is closing or closed.`);
    };
    const dirty = () => {
      if (!tabs || tabs.replica.isWriter()) schedulePersist(name, open, debounceMs, maxWaitMs);
    };

    return {
      replica: tabs?.replica,
      exec(sql, params) {
        allowWrite();
        open.db.run(sql, (params ?? []) as BindParams);
        if (open.inTransaction) open.transactionDirty = true;
        else dirty();
      },
      select<R = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ): R[] {
        const statement = open.db.prepare(sql);
        try {
          if (params && params.length > 0) statement.bind(params as BindParams);
          const rows: Record<string, unknown>[] = [];
          while (statement.step()) rows.push(statement.getAsObject());
          return rows as R[];
        } finally {
          statement.free();
        }
      },
      transaction<T>(fn: () => T): T {
        allowWrite();
        open.db.run("BEGIN");
        open.inTransaction = true;
        open.transactionDirty = false;
        let result: T;
        try {
          result = fn();
          open.db.run("COMMIT");
        } catch (error) {
          open.transactionDirty = false;
          open.db.run("ROLLBACK");
          throw error;
        } finally {
          open.inTransaction = false;
        }
        if (open.transactionDirty) dirty();
        open.transactionDirty = false;
        return result;
      },
    };
  };
}
