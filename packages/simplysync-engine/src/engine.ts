import {
  SYNC_SCHEMA_VERSION,
} from "@simplysync/protocol";
import {
  Kysely,
  DummyDriver,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from "kysely";
import {
  SyncInitError,
  type Database,
  type Query,
  type SchemaDefinition,
  type SyncEngine,
  type SyncEngineConfig,
  type SyncEngineDeps,
} from "./engine-types.js";
import { createEngineState } from "./engine/state.js";
import { TOMBSTONE_RETENTION_MS } from "./engine/constants.js";
import { createStore, createClock } from "./engine/store.js";
import { createEventAdmission } from "./engine/admission.js";
import { createQueryCache } from "./engine/query-cache.js";
import { createRelaySync } from "./engine/relay.js";
import { createLifecycle } from "./engine/lifecycle.js";
import { createMutations } from "./engine/mutations.js";

// This file is the public entry point: the `createSync` factory wires the
// engine's concerns together and assembles the `SyncEngine` instance. The
// concerns themselves live in ./engine/*:
//   state.ts             — the shared mutable EngineState + notifiers
//   store.ts             — local SQLite (schema/meta/rows) + the HLC clock
//   query-cache.ts       — the reactive, stable-reference query cache
//   relay.ts             — push/pull/poll sync against a relay
//   mutations.ts         — the local write path
//   lifecycle.ts         — boot + owner management, snapshot import/export

/** Builds a compile-only Kysely instance (SQLite dialect, no real driver). */
function createCompiler<S extends SchemaDefinition>(): Kysely<Database<S>> {
  return new Kysely<Database<S>>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new SqliteIntrospector(db),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
  });
}

// Deletes are tombstones that must replicate (see engine/mutations),
// so soft-deleted rows stay in their table and a SELECT that forgets
// `isDeleted` silently returns them. It is the most common way to misuse this
// API and it fails quietly — a deleted row reappears in the UI rather than
// throwing — so say so at query-build time. Deduped by SQL text because
// createQuery is often called per render. Opt out with `{ includeDeleted: true }`
// for queries that intentionally read tombstones.
//
// This is deliberately advisory rather than a SQL parser. It catches the
// dominant case (no tombstone predicate at all); in a join, filtering one table
// can still silence the check for another.
const warnedTombstoneQueries = new Set<string>();

function warnMissingTombstoneFilter(
  sql: string,
  schema: SchemaDefinition,
): void {
  if (!/^\s*select/i.test(sql)) return;
  // Seeing isDeleted in the projection is not enough: the row is still
  // returned. Only a predicate acknowledges tombstones.
  const predicateStart = sql.search(/\b(?:where|having)\b/i);
  if (
    predicateStart >= 0 &&
    sql.slice(predicateStart).includes('"isDeleted"')
  ) {
    return;
  }
  const tables = Object.keys(schema).filter((table) =>
    sql.includes(`"${table}"`),
  );
  if (tables.length === 0 || warnedTombstoneQueries.has(sql)) return;
  warnedTombstoneQueries.add(sql);
  console.warn(
    `SimplySync: this query reads ${tables.join(", ")} without an isDeleted ` +
      `filter, so soft-deleted rows are included. Add ` +
      `.where("isDeleted", "=", 0), or pass { includeDeleted: true } to ` +
      `createQuery if that is intended.\n  ${sql}`,
  );
}

/**
 * Gives every relay request a deadline. Without one, a request whose socket
 * stalls never settles; the sync pass awaiting it never ends, and every later
 * sync() joins that same pass, so the device stops syncing for the session.
 * A caller-supplied signal (the restore probe has its own) is left alone.
 *
 * The timer is not cleared when headers arrive, so it also bounds reading the
 * body. If it fires after the body was read, the abort does nothing.
 */
function withDeadline(fetchImpl: typeof fetch, timeoutMs: number): typeof fetch {
  if (typeof AbortController === "undefined") return fetchImpl;
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (init?.signal) return fetchImpl(input, init);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const reason = Object.assign(
        new Error(`Relay request timed out after ${timeoutMs} ms.`),
        { kind: "timeout" },
      );
      controller.abort(reason);
    }, timeoutMs) as { unref?: () => void };
    // Don't hold a short-lived Node/Bun process open for a finished request.
    timer.unref?.();
    return fetchImpl(input, { ...init, signal: controller.signal });
  }) as typeof fetch;
}

export const createSync =
  (deps: SyncEngineDeps) =>
  <S extends SchemaDefinition>(
    schema: S,
    config: SyncEngineConfig,
  ): SyncEngine<S> => {
    const schemaVersion = config.schemaVersion ?? SYNC_SCHEMA_VERSION;
    if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
      throw new Error(
        "SimplySync schemaVersion must be a positive safe integer.",
      );
    }
    const compiler = createCompiler<S>();
    // ponytail: total deadline, not idle timeout; a push of large events on a
    // very slow uplink can exceed it, raise requestTimeoutMs if that happens.
    const fetchImpl = withDeadline(
      deps.fetch ?? globalThis.fetch,
      typeof config.requestTimeoutMs === "number" && config.requestTimeoutMs > 0
        ? config.requestTimeoutMs
        : 60_000,
    );

    // Assemble the concerns in dependency order: each closes over the shared
    // `state`; later groups receive earlier ones as plain parameters (no group
    // references a not-yet-built sibling, and none reference `instance`).
    const state = createEngineState(config);
    const store = createStore(state, schema, config, schemaVersion);
    const clock = createClock(state, store);
    const queryCache = createQueryCache(state, schema);
    // One ladder decides what happens to an arriving event, whichever path
    // delivered it (relay pull or deferred replay).
    const admission = createEventAdmission(store, clock, schema, schemaVersion);
    const relay = createRelaySync(
      state,
      store,
      admission,
      queryCache,
      schema,
      config,
      fetchImpl,
      schemaVersion,
    );
    const mutations = createMutations(
      state,
      store,
      clock,
      queryCache,
      relay,
      schema,
      schemaVersion,
      config.maxEventBytes ?? 256 * 1024,
    );
    const lifecycle = createLifecycle(
      state,
      store,
      queryCache,
      relay,
      schema,
      deps,
      config,
      fetchImpl,
    );

    // engine.ready: kick off init exactly once; every awaiting method uses this
    // single promise (loadQuery, the appOwner getter).
    const ready = lifecycle.init().then(async () => {
      const driver = state.driver;
      const replica = driver?.replica;
      if (!replica || !state.identity) return;
      state.syncListeners.add(() => replica.publishState(state.syncState));
      await replica.start(state.identity.ownerId, {
        apply(payloads, local) {
          const changed = new Set<string>();
          driver.transaction(() => {
            for (const json of payloads) {
              const payload = JSON.parse(json);
              const outcome = admission.admit(payload.hlc, payload, json);
              if (outcome.kind === "rejected") throw new Error("Invalid local event.");
              if (outcome.kind === "applied") changed.add(outcome.table);
              if (!local) store.insertPendingOutboxEvent(payload.hlc, json);
            }
          });
          if (changed.size) queryCache.refreshQueries(changed);
          if (!local) void relay.sync().catch(() => undefined);
        },
        refresh() {
          // Keep the clock monotonic even if a newer local write is still in flight.
          const { time, counter } = store.clockHighWaterMark();
          if (time > state.hlcTime || (time === state.hlcTime && counter > state.hlcCounter)) {
            state.hlcTime = time;
            state.hlcCounter = counter;
          }
          queryCache.refreshQueries(Object.keys(schema));
        },
        sync: relay.syncNow,
        resume: () => void relay.sync().catch(() => undefined),
        setSyncState: state.setSyncState,
        getSyncState: () => state.syncState,
      });
    });
    // What every other awaiting method waits on: boot finished, or refused a
    // credential (docs/local-first/sync.md, "Identity at boot"). A refused
    // engine still reads local rows and runs the recovery calls; each method
    // decides what it can do without an identity. Created per call so that
    // an unawaited `ready` rejects exactly as it always did.
    const booted = (): Promise<void> =>
      ready.catch((caught: unknown) => {
        if (!(caught instanceof SyncInitError)) throw caught;
      });

    // Retain synced tombstones until the protocol has a durable, cross-device
    // delete watermark. Hard-deleting/compacting them today lets a long-offline
    // device resurrect stale data. Durable relay history keeps this guard
    // active after transports are detached.
    // A refused boot hard-deletes nothing: the rows may be restored under
    // their owner, whose peers can still resurrect them.
    const peersMayResurrect = () =>
      state.refusal !== null ||
      // Only the snapshot writer can make a local hard delete durable.
      state.driver?.replica?.isWriter() === false ||
      state.transports.length > 0 ||
      store.hasRelayHistory();

    const finishPurge = (purged: number, tables: Iterable<string>) => {
      if (purged > 0) {
        // A local-only purge has no incoming sync to invalidate trash views.
        queryCache.refreshQueries(tables);
        void relay.sync().catch(() => undefined);
      }
      return { purged };
    };

    const replaceOwner = async <T>(action: () => Promise<T>) => {
      await booted();
      const replica = state.driver?.replica;
      return replica ? replica.replaceOwner(action, () => state.identity?.ownerId) : action();
    };

    const instance: SyncEngine<S> = {
      createQuery(fn, options) {
        const compiled = fn(compiler).compile();
        if (!options?.includeDeleted) {
          warnMissingTombstoneFilter(compiled.sql, schema);
        }
        return {
          sql: compiled.sql,
          parameters: compiled.parameters as readonly unknown[],
          Row: undefined as never,
        };
      },
      getQueryRows<R>(query: Query<R>) {
        return queryCache.getRows(query) as readonly R[];
      },
      async loadQuery<R>(query: Query<R>) {
        await booted();
        return queryCache.loadRows(query) as readonly R[];
      },
      subscribeQuery(query) {
        return queryCache.subscribeQuery(query);
      },
      insert(table, values, options) {
        return mutations.mutate(
          table,
          values,
          "insert",
          options,
        );
      },
      update(table, values, options) {
        return mutations.mutate(
          table,
          values,
          "update",
          options,
        );
      },
      upsert(table, values, options) {
        return mutations.mutate(
          table,
          values,
          "upsert",
          options,
        );
      },
      batch(ops, options) {
        return mutations.batch(
          ops as ReadonlyArray<{
            table: string;
            values: Record<string, unknown>;
            mode?: "insert" | "update" | "upsert" | "delete";
            expectedUpdatedAt?: string;
          }>,
          options,
        );
      },
      restore(table, id, expectedUpdatedAt, options) {
        return mutations.mutate(
          table,
          { id },
          "restore",
          { ...options, expectedUpdatedAt, expectedDeleted: true },
        );
      },
      delete(table, id, options) {
        return mutations.mutate(table, { id }, "delete", options);
      },
      deleteMany(table, ids, options) {
        return mutations.batch(
          ids.map((id) => ({ table, values: { id }, mode: "delete" as const })),
          options,
        );
      },
      get appOwner() {
        // STABLE promise reference (React `use()`); reset only on owner switch.
        // Resolves null while boot is refused.
        state.appOwnerPromise ??= booted().then(() => state.appOwnerValue);
        return state.appOwnerPromise;
      },
      restoreAppOwner(recoveryKey, options) {
        return replaceOwner(() => lifecycle.restoreAppOwner(
          recoveryKey,
          options,
          instance.reloadApp,
        ));
      },
      resetAppOwner(options?: { force?: boolean }) {
        return replaceOwner(() => lifecycle.resetAppOwner(options, instance.reloadApp));
      },
      rekeyAppOwner(options) {
        return replaceOwner(() => lifecycle.rekeyAppOwner(options));
      },
      async closePreviousAppOwner(options) {
        await booted();
        return lifecycle.closePreviousAppOwner(options);
      },
      async exportDatabase(options) {
        await booted();
        return lifecycle.exportDatabase(options);
      },
      importDatabase(envelope, options) {
        return replaceOwner(() => lifecycle.importDatabase(envelope, options, instance.reloadApp));
      },
      subscribeError(listener) {
        state.errorListeners.add(listener);
        return () => state.errorListeners.delete(listener);
      },
      getError() {
        return state.error;
      },
      subscribeSyncState(listener) {
        state.syncListeners.add(listener);
        return () => state.syncListeners.delete(listener);
      },
      getSyncState() {
        return state.syncState;
      },
      getSyncLog(limit) {
        return store.recentSyncLog(limit);
      },
      getPendingOutboxCount() {
        return store.pendingOutboxCount();
      },
      async getRelayStatuses() {
        await booted();
        return relay.getRelayStatuses();
      },
      purgeDeleted(options) {
        if (peersMayResurrect()) {
          return { purged: 0 };
        }
        const olderThanMs = options?.olderThanMs ?? TOMBSTONE_RETENTION_MS;
        const purged = store.purgeDeleted(olderThanMs, Date.now());
        return finishPurge(purged, Object.keys(schema));
      },
      purgeRows(rows) {
        if (peersMayResurrect()) {
          return { purged: 0 };
        }
        const purged = store.purgeRows(rows);
        return finishPurge(purged, rows.map((row) => row.table));
      },
      setTransports(next) {
        relay.setTransports(next);
      },
      sync() {
        const replica = state.driver?.replica;
        return replica && !replica.isWriter() ? replica.sync() : relay.syncNow();
      },
      close: lifecycle.close,
      reloadApp() {
        if (deps.reloadApp) {
          // Reported, not thrown: callers reach here after the owner switch
          // already committed, so a failed reload must not look like a failed
          // restore.
          void Promise.resolve()
            .then(deps.reloadApp)
            .catch((caught) =>
              console.error("SimplySync: reloadApp failed", caught),
            );
          return;
        }
        globalThis.location?.reload?.();
      },
      ready,
    };

    return instance;
  };
