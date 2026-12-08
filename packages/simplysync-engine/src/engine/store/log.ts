import { SYNC_LOG_CAP, SYNC_LOG_TABLE } from "../constants.js";
import type { SyncFailureKind, SyncLogEntry } from "../../engine-types.js";
import type { EngineState } from "../state.js";

/**
 * Device-local sync diagnostics log (never synced).
 * Reads `state.driver` at call time, so it no-ops before the driver opens.
 */
export function createSyncLog(state: EngineState) {
  // --- Sync diagnostics log (device-local; not synced) -----------------------

  const appendSyncLog = (entry: {
    relay: string;
    phase: string;
    result: "ok" | "fail";
    kind?: SyncFailureKind;
    message?: string;
    pushed?: number;
    pulled?: number;
    applied?: number;
  }) => {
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
      .select<{
        seq: number;
        at: string;
        relay: string;
        phase: string;
        result: "ok" | "fail";
        kind: SyncFailureKind | null;
        message: string | null;
        pushed: number;
        pulled: number;
        applied: number;
      }>(
        `select * from "${SYNC_LOG_TABLE}" order by seq desc limit ?`,
        [limit],
      )
      .map((row) => ({
        seq: row.seq,
        at: row.at,
        relay: row.relay,
        phase: row.phase,
        result: row.result,
        kind: row.kind ?? undefined,
        message: row.message ?? undefined,
        pushed: row.pushed,
        pulled: row.pulled,
        applied: row.applied,
      }));
  };

  return {
    appendSyncLog,
    recentSyncLog,
  };
}
