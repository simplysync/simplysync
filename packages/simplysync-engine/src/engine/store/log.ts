import { SYNC_LOG_CAP, SYNC_LOG_TABLE } from "../constants.js";
import type { SyncFailureKind, SyncLogEntry } from "../../engine-types.js";
import type { EngineState } from "../state.js";

// Both shapes derive from the public `SyncLogEntry`, so a new log field is
// declared once. A caller supplies everything but the stamps the store adds
// (`seq`, `at`), and may omit the counters; SQLite stores absent values as NULL.
type Counter = "pushed" | "pulled" | "applied";
type SyncLogInput = Omit<SyncLogEntry, "seq" | "at" | Counter> &
  Partial<Pick<SyncLogEntry, Counter>>;
type SyncLogRow = Omit<SyncLogEntry, "kind" | "message"> & {
  kind: SyncFailureKind | null;
  message: string | null;
};

/**
 * Device-local sync diagnostics log (never synced).
 * Reads `state.driver` at call time, so it no-ops before the driver opens.
 */
export function createSyncLog(state: EngineState) {
  // --- Sync diagnostics log (device-local; not synced) -----------------------

  const appendSyncLog = (entry: SyncLogInput) => {
    const { driver } = state;
    if (!driver) return;
    driver.exec(
      `insert into "${SYNC_LOG_TABLE}" (at, relay, phase, result, kind, message, pushed, pulled, applied) ` +
        `values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        new Date().toISOString(),
        entry.relay,
        entry.phase,
        entry.result,
        entry.kind ?? null,
        entry.message ?? null,
        entry.pushed ?? 0,
        entry.pulled ?? 0,
        entry.applied ?? 0,
      ],
    );
    // Ring buffer: drop everything older than the most recent SYNC_LOG_CAP rows.
    driver.exec(
      `delete from "${SYNC_LOG_TABLE}" where seq <= ` +
        `(select seq from "${SYNC_LOG_TABLE}" order by seq desc limit 1 offset ?)`,
      [SYNC_LOG_CAP],
    );
  };

  const recentSyncLog = (limit = 100): SyncLogEntry[] => {
    const { driver } = state;
    if (!driver) return [];
    return driver
      .select<SyncLogRow>(
        `select * from "${SYNC_LOG_TABLE}" order by seq desc limit ?`,
        [limit],
      )
      .map((row) => ({
        ...row,
        kind: row.kind ?? undefined,
        message: row.message ?? undefined,
      }));
  };

  return {
    appendSyncLog,
    recentSyncLog,
  };
}
