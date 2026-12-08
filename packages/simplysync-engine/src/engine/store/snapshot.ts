import type { DbSnapshot, SchemaDefinition } from "../../engine-types.js";
import { SYNC_META_TABLE } from "../constants.js";
import type { EngineState } from "../state.js";
import { isPortableMetaKey, type MetaStore } from "./meta.js";
import { SYSTEM_COLUMNS, type RowStore } from "./rows.js";
import { OWNER_KEY } from "./owner.js";

/**
 * Whole-database export/import for device switch and backup.
 * Reads `state.driver` at call time, so it no-ops before the driver opens.
 */
export function createSnapshotStore(
  state: EngineState,
  schema: SchemaDefinition,
  meta: MetaStore,
  rows: RowStore,
) {
  const { setMeta } = meta;
  const { writeRow, projectRow, wipeLocalData } = rows;

  // A driver-agnostic full snapshot: every row of every schema table (including
  // soft-deleted rows + system columns) and the sync metadata worth preserving
  // across a device switch — the HLC high-water mark (so the clock can't
  // regress) and per-relay pull cursors. The recovery credential is supplied by
  // the caller (the store has no identity). Phrase-backed snapshots retain the
  // legacy `mnemonic` field so older engines can continue to import them.
  const exportSnapshot = (
    recoveryKey: string,
    mnemonic?: string,
  ): DbSnapshot => {
    const { driver } = state;
    const tables: Record<string, Record<string, unknown>[]> = {};
    const meta: Record<string, string> = {};
    if (driver) {
      // Rows and delivery metadata must describe the same committed version.
      driver.transaction(() => {
        for (const table of Object.keys(schema)) {
          tables[table] = driver.select<Record<string, unknown>>(
            `select * from "${table}"`,
          );
        }
        const metaRows = driver.select<{ key: string; value: string }>(
          `select key, value from "${SYNC_META_TABLE}"`,
        );
        for (const { key, value } of metaRows) {
          if (!isPortableMetaKey(key)) continue;
          meta[key] = value;
        }
      });
    }
    return {
      format: "simplysync-db-snapshot",
      version: 1,
      exportedAt: new Date().toISOString(),
      recoveryKey,
      ...(mnemonic ? { mnemonic } : {}),
      tables,
      meta,
    };
  };

  // Validate the complete runtime shape and every row before restore changes
  // secure storage or starts the database replacement. importSnapshot is
  // transactional, but the owner credential lives outside SQLite; a separate
  // preflight keeps a malformed backup from changing either one.
  const validateSnapshot = (snapshot: DbSnapshot): void => {
    if (
      !snapshot.tables
      || typeof snapshot.tables !== "object"
      || Array.isArray(snapshot.tables)
      || !snapshot.meta
      || typeof snapshot.meta !== "object"
      || Array.isArray(snapshot.meta)
    ) {
      throw new Error("Backup contains malformed tables or metadata.");
    }
    for (const [key, value] of Object.entries(snapshot.meta)) {
      if (typeof value !== "string") {
        throw new Error(`Backup metadata ${key} must be a string.`);
      }
    }
    for (const [table, rows] of Object.entries(snapshot.tables)) {
      if (!Array.isArray(rows)) {
        throw new Error(`Backup table ${table} must contain an array of rows.`);
      }
      const seenIds = new Set<string>();
      for (const value of rows) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error(`Backup table ${table} contains a malformed row.`);
        }
        if (!schema[table]) continue; // a newer schema's row stays opaque
        const { row, error } = projectRow(table, value);
        if (error) throw new Error(error);
        for (const name of SYSTEM_COLUMNS) {
          if (!(name in row)) {
            throw new Error(`Backup row ${table} is missing ${name}.`);
          }
        }
        const id = row.id as string;
        if (seenIds.has(id)) {
          throw new Error(`Backup table ${table} contains duplicate id ${id}.`);
        }
        seenIds.add(id);
      }
    }
  };

  // Replace all local data with a snapshot. Atomic: wipe, re-write every row
  // verbatim (preserving each row's `updatedAt` HLC so LWW stays correct) and
  // restore the sync metadata, then mark the database as `ownerId`'s. The
  // credential itself is handled by the caller.
  const importSnapshot = (snapshot: DbSnapshot, ownerId: string): void => {
    const { driver } = state;
    if (!driver) return;
    validateSnapshot(snapshot);
    driver.transaction(() => {
      wipeLocalData();
      for (const [table, rows] of Object.entries(snapshot.tables)) {
        if (!schema[table]) continue; // ignore tables not in the current schema
        for (const row of rows) {
          // A snapshot exported by a newer app version can carry a column
          // this schema doesn't have yet (same additive-migration exposure
          // as applyRemoteRow in relay.ts) — project it away instead of
          // letting one row's unknown column roll back the whole restore.
          const { row: projected, error } = projectRow(table, row);
          if (error) throw new Error(`${table}: ${error}`);
          writeRow(table, projected);
        }
      }
      for (const [key, value] of Object.entries(snapshot.meta)) {
        // Snapshots written before this filter existed carry these keys too.
        if (!isPortableMetaKey(key)) continue;
        setMeta(key, value);
      }
      setMeta(OWNER_KEY, ownerId);
    });
  };

  return {
    exportSnapshot,
    validateSnapshot,
    importSnapshot,
  };
}
