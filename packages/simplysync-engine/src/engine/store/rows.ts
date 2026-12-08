import { compareHlc, parseHlc, type SyncPayload } from "@simplysync/protocol";
import type { SchemaDefinition } from "../../engine-types.js";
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

// Extract the wall-clock millis encoded in an HLC's first segment
// (`base36(millis,10)-base36(counter,4)-deviceId`). Returns null if malformed.
function hlcMillis(hlc: string): number | null {
  return parseHlc(hlc)?.millis ?? null;
}

// Columns every table carries besides the schema's typed columns (see the
// DDL built in ensureSchema): `id` (primary key) plus `createdAt`,
// `updatedAt`, `isDeleted` appended after the schema-defined columns. These
// live outside `schema[table]`, so coerceValues alone would drop them.
export const SYSTEM_COLUMNS = ["id", "createdAt", "updatedAt", "isDeleted"] as const;

/**
 * App-table rows: coercion against the typed schema, last-writer-wins
 * apply, wipes, and tombstone purges.
 * Reads `state.driver` at call time, so it no-ops before the driver opens.
 */
export function createRowStore(state: EngineState, schema: SchemaDefinition) {
  const writeRow = (table: string, row: Record<string, unknown>): void => {
    const { driver } = state;
    if (!driver) return;
    const keys = Object.keys(row);
    const placeholders = keys.map(() => "?").join(", ");
    const updates = keys
      .filter((k) => k !== "id")
      .map((k) => `"${k}" = excluded."${k}"`)
      .join(", ");
    driver.exec(
      `insert into "${table}" (${keys
        .map((k) => `"${k}"`)
        .join(", ")}) values (${placeholders}) on conflict("id") do update set ${updates}`,
      keys.map((k) => row[k] as unknown),
    );
  };

  const coerceValues = (
    table: string,
    values: Record<string, unknown>,
  ): { row: Record<string, unknown>; error: string | null } => {
    const columns = schema[table];
    const row: Record<string, unknown> = {};
    for (const [name, type] of Object.entries(columns)) {
      if (!(name in values)) continue;
      const result = type.from(values[name]);
      if (!result.ok)
        return { row, error: `${table}.${name}: ${result.error.message}` };
      row[name] = result.value;
    }
    return { row, error: null };
  };

  const validateSystemColumn = (
    name: (typeof SYSTEM_COLUMNS)[number],
    value: unknown,
  ): string | null => {
    switch (name) {
      case "id":
        return typeof value === "string" && value.length > 0
          ? null
          : "Expected a non-empty id string.";
      case "createdAt":
        return typeof value === "string"
          ? null
          : "Expected a string.";
      case "updatedAt":
        return typeof value === "string" && parseHlc(value) !== null
          ? null
          : "Expected a valid SimplySync HLC.";
      case "isDeleted":
        return value === 0 || value === 1
          ? null
          : "Expected a SQLite boolean (0 or 1).";
    }
  };

  // Project an arbitrary row object — a decrypted remote payload's value, or a
  // row from an imported snapshot — onto exactly the columns *this* schema
  // knows: the system columns plus whatever coerceValues recognizes as a
  // typed business column. Any other key (e.g. a column a newer app version
  // added) is silently dropped instead of reaching writeRow, which would
  // otherwise throw "no column named …" and lose the whole row. This is what
  // keeps additive migrations wire-compatible on the *read* side, matching
  // the write side's coerceValues-based projection in mutate().
  const projectRow = (
    table: string,
    values: Record<string, unknown>,
  ): {
    row: Record<string, unknown>;
    error: string | null;
    /** Keys this schema has no column for — a newer app version's data. */
    dropped: readonly string[];
  } => {
    const row: Record<string, unknown> = {};
    const known = new Set<string>([...Object.keys(schema[table]), ...SYSTEM_COLUMNS]);
    const dropped = Object.keys(values).filter((name) => !known.has(name));
    for (const [name, type] of Object.entries(schema[table])) {
      if (!(name in values)) continue;
      const value = values[name];
      const result = type.from(value);
      if (!result.ok) {
        // SQLite fills omitted columns with NULL. A later partial update reads
        // those NULLs back and includes the merged row in its sync payload,
        // even when the application's type for that column is non-null. NULL
        // therefore means "no value was ever supplied", not an invalid remote
        // mutation. Omitting it preserves the peer's value on conflict (and
        // lets SQLite use NULL for a new row) while still rejecting every
        // genuinely invalid non-null value.
        if (value === null) continue;
        return {
          row,
          error: `${table}.${name}: ${result.error.message}`,
          dropped,
        };
      }
      row[name] = result.value;
    }
    for (const name of SYSTEM_COLUMNS) {
      if (!(name in values)) continue;
      const value = values[name];
      const message = validateSystemColumn(name, value);
      if (message) return { row, error: `${table}.${name}: ${message}`, dropped };
      row[name] = value;
    }
    return { row, error: null, dropped };
  };

  // Apply one replicated payload under last-writer-wins: keep the local row
  // when its HLC is newer, otherwise project the payload onto the local
  // schema (unknown columns from a newer app version are dropped, not fatal —
  // see projectRow) and write it. Shared by the relay pull path and the
  // cross-tab apply path so both merge identically.
  //
  // `dropped` names the columns this build could not store. The caller
  // retains such a payload so the boot sweep after an upgrade can replay it:
  // by then the row is already here at the SAME version, so a replay fills
  // only the columns that are still NULL locally and touches nothing else. A
  // strictly newer local version reports nothing dropped — under row-level
  // last-writer-wins it superseded every column the payload carried.
  const applyLwwRow = (
    payload: SyncPayload<Record<string, unknown>, number>,
  ): { wrote: boolean; dropped: readonly string[] } => {
    const { driver } = state;
    if (!driver) return { wrote: false, dropped: [] };
    const existing = driver.select<{ updatedAt: string }>(
      `select updatedAt from "${payload.table}" where id = ?`,
      [payload.rowId],
    )[0];
    const order = existing ? compareHlc(existing.updatedAt, payload.hlc) : -1;
    if (order > 0) return { wrote: false, dropped: [] };
    const { row: projected, error, dropped } = projectRow(payload.table, {
      ...payload.value,
      id: payload.rowId,
      // `hlc` is the canonical version on the wire. Native ports do not need
      // to duplicate it inside `value`, and update payloads may otherwise
      // carry the row's previous `updatedAt` (or NULL for a new row).
      updatedAt: payload.hlc,
    });
    if (error) throw new Error(error);
    if (order === 0) {
      // An HLC embeds its writing device, so a tie is this same event again
      // (resend, re-seed, or the retained replay above). Never overwrite a
      // value; only fill what is NULL.
      const local =
        driver.select<Record<string, unknown>>(
          `select * from "${payload.table}" where id = ?`,
          [payload.rowId],
        )[0] ?? {};
      const fill = Object.entries(projected).filter(
        ([name, value]) =>
          name !== "id" && value !== null && value !== undefined && local[name] === null,
      );
      if (fill.length === 0) return { wrote: false, dropped };
      driver.exec(
        `update "${payload.table}" set ${fill.map(([name]) => `"${name}" = ?`).join(", ")} where id = ?`,
        [...fill.map(([, value]) => value), payload.rowId],
      );
      return { wrote: true, dropped };
    }
    writeRow(payload.table, projected);
    return { wrote: true, dropped };
  };

  const wipeLocalData = () => {
    const { driver } = state;
    if (!driver) return;
    for (const table of Object.keys(schema)) {
      driver.exec(`delete from "${table}"`);
    }
    driver.exec(`delete from "${SYNC_OUTBOX_TABLE}"`);
    driver.exec(`delete from "${SYNC_OUTBOX_RELAY_TABLE}"`);
    driver.exec(`delete from "${SYNC_SEEN_TABLE}"`);
    driver.exec(`delete from "${SYNC_DEFERRED_TABLE}"`);
    driver.exec(`delete from "${SYNC_META_TABLE}"`);
    driver.exec(`delete from "${SYNC_LOG_TABLE}"`);
    driver.exec(`delete from "${SYNC_PURGE_TABLE}"`);
  };

  // Reclaim local space by hard-deleting old soft-deleted rows (tombstones).
  // Safe because: (1) only tombstones older than `olderThanMs` are touched, so
  // the deletion has had ample time to reach the relay and peers; (2) when
  // relays are configured, a tombstone whose delete event is still pending in
  // the outbox (not yet pushed) is kept, so an offline device can't forget a
  // delete it never sent. The relay retains the latest event per row
  // (compaction keeps tombstones), so a fresh re-sync re-applies the delete —
  // purging never resurrects data on a synced peer. Returns rows purged.
  //
  // Each hard delete also enqueues (table, id) in _sync_purge — atomically, in
  // the same transaction — so the sync loop can later ask every relay to drop
  // the row's stream (`POST /v1/streams/compact`). The queue must be written
  // here and not derived later: the streamId HMAC's input is (table, rowId),
  // which no longer exists anywhere once this delete commits.
  const hardDeleteRow = (table: string, id: string) => {
    const { driver } = state;
    if (!driver) return;
    driver.transaction(() => {
      driver.exec(`delete from "${table}" where id = ?`, [id]);
      driver.exec(
        `insert or ignore into "${SYNC_PURGE_TABLE}" (table_name, row_id) values (?, ?)`,
        [table, id],
      );
    });
  };

  const purgeDeleted = (olderThanMs: number, nowMs: number): number => {
    const { driver } = state;
    if (!driver) return 0;
    const cutoff = nowMs - olderThanMs;
    const requirePushed = state.transports.length > 0;
    let purged = 0;
    for (const table of Object.keys(schema)) {
      const rows = driver.select<{ id: string; updatedAt: string }>(
        `select id, updatedAt from "${table}" where isDeleted = 1`,
      );
      for (const row of rows) {
        const millis = hlcMillis(row.updatedAt);
        if (millis === null || millis > cutoff) continue; // too new / unparseable
        if (requirePushed) {
          const pending = driver.select(
            `select 1 from "${SYNC_OUTBOX_TABLE}" where event_id = ? and pushed_at is null limit 1`,
            [row.updatedAt],
          );
          if (pending.length > 0) continue; // delete not yet on the relay
        }
        hardDeleteRow(table, row.id);
        purged += 1;
      }
    }
    return purged;
  };

  // Immediate, user-initiated purge ("Delete Permanently" / "Empty Trash"):
  // hard-delete specific rows now, skipping the age window but keeping the two
  // non-negotiable guards — the row must already be a tombstone (never hard-
  // delete live data), and its delete event must have reached at least one
  // relay when relays are configured (otherwise an offline device would forget
  // a delete it never sent). Skipped rows stay in the trash; the caller can
  // report them ("will be removed after next sync"). Returns rows purged.
  const purgeRows = (
    rows: ReadonlyArray<{ table: string; id: string }>,
  ): number => {
    const { driver } = state;
    if (!driver) return 0;
    const requirePushed = state.transports.length > 0;
    let purged = 0;
    for (const target of rows) {
      if (!(target.table in schema)) continue; // unknown table — never raw-SQL it
      const row = driver.select<{ id: string; updatedAt: string }>(
        `select id, updatedAt from "${target.table}" where id = ? and isDeleted = 1`,
        [target.id],
      )[0];
      if (!row) continue; // absent or not a tombstone
      if (requirePushed) {
        const pending = driver.select(
          `select 1 from "${SYNC_OUTBOX_TABLE}" where event_id = ? and pushed_at is null limit 1`,
          [row.updatedAt],
        );
        if (pending.length > 0) continue; // delete not yet on the relay
      }
      hardDeleteRow(target.table, row.id);
      purged += 1;
    }
    return purged;
  };

  return {
    writeRow,
    coerceValues,
    projectRow,
    applyLwwRow,
    wipeLocalData,
    purgeDeleted,
    purgeRows,
  };
}

export type RowStore = ReturnType<typeof createRowStore>;
