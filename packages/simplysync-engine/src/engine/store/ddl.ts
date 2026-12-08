import type { SchemaDefinition, SyncEngineConfig } from "../../engine-types.js";
import {
  SYNC_DEFERRED_TABLE,
  SYNC_LOG_TABLE,
  SYNC_META_TABLE,
  SYNC_OUTBOX_RELAY_TABLE,
  SYNC_OUTBOX_TABLE,
  SYNC_PURGE_TABLE,
  SYNC_SEEN_TABLE,
} from "../constants.js";
import type { EngineState } from "../state.js";

function sqliteDefault(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  throw new Error("SimplySync schema defaults must be finite numbers or strings.");
}

/**
 * Physical schema: creates and additively migrates the app tables and the
 * `_sync_*` bookkeeping tables.
 * Reads `state.driver` at call time, so it no-ops before the driver opens.
 */
export function createSchemaDdl(
  state: EngineState,
  schema: SchemaDefinition,
  config: SyncEngineConfig,
) {
  const ensureSchema = () => {
    const { driver } = state;
    if (!driver) return;
    driver.exec("pragma journal_mode = WAL;");
    for (const [table, columns] of Object.entries(schema)) {
      const defs: string[] = ['"id" text primary key'];
      const columnTypes: Array<[string, string, unknown?]> = [];
      for (const [name, type] of Object.entries(columns)) {
        if (name === "id") continue;
        const defaultSql = type.defaultValue === undefined
          ? ""
          : ` not null default ${sqliteDefault(type.defaultValue)}`;
        defs.push(`"${name}" ${type.sqlite}${defaultSql}`);
        columnTypes.push([name, type.sqlite, type.defaultValue]);
      }
      defs.push('"createdAt" text');
      defs.push('"updatedAt" text');
      defs.push('"isDeleted" integer default 0');
      driver.exec(
        `create table if not exists "${table}" (${defs.join(", ")});`,
      );
      // Additive migration. `create table if not exists` is a no-op on a table
      // that already exists, so a schema that has grown new columns since the
      // table was first created (apps add fields as they evolve — a todo gains
      // `dueDate`, a message gains `replyToId`) would never get them. Reconcile
      // by adding any missing column: ALTER ADD COLUMN is metadata-only in
      // SQLite, and existing rows read NULL for the new column until a write
      // backfills it — which merges cleanly under LWW like any field edit. Only
      // additive (never rename/drop): old and new app versions stay
      // wire-compatible against the same relay. New *tables* are handled by the
      // create above; new *indexes* by `create index if not exists` below.
      const present = new Set(
        driver
          .select<{ name: string }>(`pragma table_info("${table}")`)
          .map((c) => c.name),
      );
      for (const [name, sqlite, defaultValue] of columnTypes) {
        if (!present.has(name)) {
          const defaultSql = defaultValue === undefined
            ? ""
            : ` not null default ${sqliteDefault(defaultValue)}`;
          driver.exec(
            `alter table "${table}" add column "${name}" ${sqlite}${defaultSql};`,
          );
        } else if (defaultValue !== undefined) {
          // Databases created before a column gained a declared default may
          // contain NULLs. Normalize them once so subsequent merged payloads
          // match the schema's canonical row shape on every platform.
          driver.exec(`update "${table}" set "${name}" = ? where "${name}" is null`, [
            defaultValue,
          ]);
        }
      }
    }
    for (const { name, table, columns } of config.indexes ?? []) {
      if (!table || columns.length === 0) continue;
      driver.exec(
        `create index if not exists "${name}" on "${table}" (${columns
          .map((c) => `"${c}"`)
          .join(", ")});`,
      );
    }
    // `payload_json` holds the plaintext event (same trust level as the local
    // row itself) written SYNCHRONOUSLY, in the same transaction as the row it
    // replicates — see insertPendingOutboxEvent. `envelope_json` starts as ''
    // ("not yet sealed") and is filled in by the async seal step
    // (sealPendingOutbox in relay/push.ts) before the row is ever pushed; a relay
    // only ever receives envelope_json, never payload_json. This makes the row
    // write and its outbox marker atomic without requiring the (necessarily
    // async) encryption step to run inside the write transaction.
    driver.exec(
      `create table if not exists "${SYNC_OUTBOX_TABLE}" (event_id text primary key, payload_json text, envelope_json text not null default '', pushed_at text);`,
    );
    // Additive migration for databases created before payload_json existed:
    // `create table if not exists` above is a no-op on them, so backfill the
    // column here (metadata-only in SQLite). Their existing rows already carry
    // a real (sealed) envelope_json and a NULL payload_json, which reads as
    // "already sealed" below — nothing to re-encrypt, no data loss.
    const outboxColumns = new Set(
      driver
        .select<{ name: string }>(`pragma table_info("${SYNC_OUTBOX_TABLE}")`)
        .map((c) => c.name),
    );
    if (!outboxColumns.has("payload_json")) {
      driver.exec(
        `alter table "${SYNC_OUTBOX_TABLE}" add column payload_json text;`,
      );
    }
    // A cursor says only that a relay accepted some highest event id; it cannot
    // prove that a lower-sorting event which arrived later (for example from a
    // sibling browser tab) reached that relay. Keep exact acknowledgements while
    // an event is in the outbox so every configured relay gets one attempt.
    driver.exec(
      `create table if not exists "${SYNC_OUTBOX_RELAY_TABLE}" (` +
        `event_id text not null, relay text not null, ` +
        `primary key (event_id, relay));`,
    );
    driver.exec(
      `create table if not exists "${SYNC_SEEN_TABLE}" (event_id text primary key);`,
    );
    driver.exec(
      `create table if not exists "${SYNC_DEFERRED_TABLE}" (` +
        `event_id text primary key, payload_json text not null, retry_after_ms integer);`,
    );
    // NULL means the payload is opaque until a schema/app upgrade (unknown
    // table or future payload version). A timestamp means only wall-clock
    // recovery is needed. Older databases predate the distinction, so their
    // rows start opaque and are classified once by the bounded boot replay.
    const deferredColumns = new Set(
      driver
        .select<{ name: string }>(`pragma table_info("${SYNC_DEFERRED_TABLE}")`)
        .map((column) => column.name),
    );
    if (!deferredColumns.has("retry_after_ms")) {
      driver.exec(
        `alter table "${SYNC_DEFERRED_TABLE}" add column retry_after_ms integer;`,
      );
    }
    driver.exec(
      `create index if not exists "${SYNC_DEFERRED_TABLE}_retry" ` +
        `on "${SYNC_DEFERRED_TABLE}" (retry_after_ms, event_id);`,
    );
    driver.exec(
      `create table if not exists "${SYNC_META_TABLE}" (key text primary key, value text not null);`,
    );
    driver.exec(
      `create table if not exists "${SYNC_LOG_TABLE}" (` +
        `seq integer primary key autoincrement, at text not null, relay text not null, ` +
        `phase text not null, result text not null, kind text, message text, ` +
        `pushed integer not null default 0, pulled integer not null default 0, ` +
        `applied integer not null default 0);`,
    );
    // Purged rows whose relay streams still await `POST /v1/streams/compact`.
    // Written in the SAME transaction as the hard delete (purgeDeleted /
    // purgeRows) because the streamId can't be re-derived once the row is gone
    // — the HMAC input is (table, rowId). `acked_bases` is a JSON array of
    // relay base URLs that have acknowledged; the drain (relay.ts) deletes the
    // row once every currently-configured relay is in it.
    driver.exec(
      `create table if not exists "${SYNC_PURGE_TABLE}" (` +
        `table_name text not null, row_id text not null, ` +
        `acked_bases text not null default '[]', ` +
        `primary key (table_name, row_id));`,
    );
  };

  return {
    ensureSchema,
  };
}
