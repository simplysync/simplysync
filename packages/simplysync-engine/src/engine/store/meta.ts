import {
  SYNC_DEFERRED_TABLE,
  SYNC_META_TABLE,
  SYNC_OUTBOX_RELAY_TABLE,
  SYNC_OUTBOX_TABLE,
  SYNC_PURGE_TABLE,
  SYNC_SEEN_TABLE,
} from "../constants.js";
import type { EngineState } from "../state.js";

// `_sync_meta` keys naming the owner whose rows this database holds, and an
// owner switch in flight. An on-disk contract shared with the Swift and Kotlin
// ports (docs/local-first/sync.md, "Identity at boot").
const OWNER_KEY_PREFIX = "owner:";

// The three per-relay key prefixes. `relayStateKeys` is the single list that
// `hasRelayHistory` scans and `resetRelaySyncState` deletes, so the two can
// no longer disagree about what "this device knows about a relay" means.
export const pullCursorKey = (base: string) => `cursor:${base}`;

export const pushCursorKey = (base: string) => `push:${base}`;

export const backfillMarkerKey = (base: string) => `backfill:${base}`;

// The relay's database identity, echoed in every pull page. A different
// value under the same URL means the relay was rebuilt (lost volume, fresh
// deploy) and its event log — including events this device already pushed —
// is gone. Reset with the cursor: it describes the same log.
export const epochKey = (base: string) => `epoch:${base}`;

export const relayStateKeys = (base: string) => [
  pullCursorKey(base),
  pushCursorKey(base),
  backfillMarkerKey(base),
  epochKey(base),
];

// What a snapshot may carry between devices. The pull cursor and clock mark
// describe the owner's data and must travel. `push:`/`backfill:` describe
// what THIS device's outbox has delivered — and the outbox itself is not in
// the snapshot. Carrying them made the importing device believe every relay
// already held the exporter's rows, so any edit still pending in the
// exporter's outbox could never replicate from the new device.
export const isPortableMetaKey = (key: string): boolean =>
  !key.startsWith(pushCursorKey("")) &&
  !key.startsWith(backfillMarkerKey("")) &&
  !key.startsWith(OWNER_KEY_PREFIX);

// A temporary `setTransports([])` must not turn a previously synced database
// into a "local-only" one for tombstone GC. Relay cursors/backfill markers
// are durable evidence that stale peers may still exist. Resets that delete
// them but keep the rows (re-key, wiped relay) leave `relayHistoryKey`
// behind, so the evidence outlives them; only a full local wipe drops it.
// Portable in snapshots like `cursor:`: the imported rows have the same peers.
export const relayHistoryKey = "relay:history";

/**
 * The `_sync_meta` key/value table: relay cursors, epochs, backfill markers,
 * relay history, and the HLC high-water mark.
 * Reads `state.driver` at call time, so it no-ops before the driver opens.
 */
export function createMetaStore(state: EngineState) {
  // `_sync_meta` is a string-keyed table, and those key strings are an on-disk
  // contract the Kotlin and Swift ports read too — they are not renameable.
  // What is not a contract is every caller having to spell them: a key typed
  // in one module and globbed in another drifts apart with no type error and
  // no failing test. The keys live here and callers ask for facts instead.
  const getMeta = (key: string): string | null => {
    if (!state.driver) return null;
    const rows = state.driver.select<{ value: string }>(
      `select value from "${SYNC_META_TABLE}" where key = ?`,
      [key],
    );
    return rows[0]?.value ?? null;
  };

  const setMeta = (key: string, value: string) => {
    state.driver?.exec(
      `insert into "${SYNC_META_TABLE}" (key, value) values (?, ?) on conflict(key) do update set value = excluded.value`,
      [key, value],
    );
  };

  const pullCursor = (base: string): string | null => getMeta(pullCursorKey(base));

  const setPullCursor = (base: string, cursor: string): void =>
    setMeta(pullCursorKey(base), cursor);

  const pushCursor = (base: string): string | null => getMeta(pushCursorKey(base));

  const relayEpoch = (base: string): string | null => getMeta(epochKey(base));

  const setRelayEpoch = (base: string, epoch: string): void =>
    setMeta(epochKey(base), epoch);

  // The HLC high-water mark, so the clock stays monotonic across restarts.
  const clockHighWaterMark = (): { time: number; counter: number } => ({
    time: Number(getMeta("hlc:time") ?? "0") || 0,
    counter: Number(getMeta("hlc:counter") ?? "0") || 0,
  });

  const setClockHighWaterMark = (time: number, counter: number): void => {
    setMeta("hlc:time", String(time));
    setMeta("hlc:counter", String(counter));
  };

  const keepRelayHistory = (): void => {
    if (hasRelayHistory()) setMeta(relayHistoryKey, "1");
  };

  const hasRelayHistory = (): boolean => {
    if (!state.driver) return false;
    const prefixes = [
      ...relayStateKeys("").map((key) => `${key}*`),
      relayHistoryKey,
    ];
    return (
      state.driver.select(
        `select 1 from "${SYNC_META_TABLE}" ` +
          `where ${prefixes.map(() => "key glob ?").join(" or ")} ` +
          `limit 1`,
        prefixes,
      ).length > 0
    );
  };

  // Forget everything this device knows about one relay. Used when a relay has
  // lost its data (wiped volume, fresh deploy, restored from an older backup):
  // its event `seq` counter restarts, so a stale pull cursor matches nothing and
  // sync stalls silently and permanently. Clearing `cursor:` re-pulls from zero
  // (the seen-set dedupes), and clearing `push:`/`backfill:` re-arms
  // `backfillOutboxForNewRelay` so this device re-seeds the owner's rows. The
  // delivery rows must go too, or `pushOutbox` skips every event it already
  // acknowledged for that relay and the re-seed pushes nothing.
  const resetRelaySyncState = (base: string): void => {
    const { driver } = state;
    if (!driver) return;
    driver.transaction(() => {
      keepRelayHistory();
      driver.exec(
        `delete from "${SYNC_OUTBOX_RELAY_TABLE}" where relay = ?`,
        [base],
      );
      const keys = relayStateKeys(base);
      driver.exec(
        `delete from "${SYNC_META_TABLE}" where key in (${keys.map(() => "?").join(", ")})`,
        keys,
      );
    });
  };

  // Re-key: keep every app row and tombstone, forget everything that belongs to
  // the old owner's relay accounts. The outbox goes whole — its envelopes are
  // sealed under the old owner's key and name its ownerId, so no relay would
  // take them for the new one — and so do every relay's cursors, push marks
  // and backfill markers, configured or merely remembered. The next pass then
  // re-seeds each relay through the ordinary backfill, which rebuilds one
  // upsert per current row, unsent edits included. Opaque deferred events
  // (newer-schema tables, columns this build drops) are rows this device cannot
  // rebuild, so they are queued as-is, ahead of the backfill: for a row whose
  // stored version dropped columns, the full payload claims the event id first.
  //
  // Safe under either owner, which is what lets the caller run it before the
  // new credential is durable: under the old owner it is a wiped-relay
  // re-seed that the relays dedupe.
  const resetOwnerSyncState = (): void => {
    const { driver } = state;
    if (!driver) return;
    const prefixes = relayStateKeys("").map((key) => `${key}*`);
    driver.transaction(() => {
      // The old owner's other devices may still hold rows these tombstones
      // deleted, and may join the new owner keeping them.
      keepRelayHistory();
      driver.exec(`delete from "${SYNC_OUTBOX_TABLE}"`);
      driver.exec(`delete from "${SYNC_OUTBOX_RELAY_TABLE}"`);
      driver.exec(`delete from "${SYNC_SEEN_TABLE}"`);
      // Stream ids derive from the old owner's streamKey; the new owner's
      // relays never held those streams.
      driver.exec(`delete from "${SYNC_PURGE_TABLE}"`);
      driver.exec(
        `delete from "${SYNC_META_TABLE}" where ${prefixes.map(() => "key glob ?").join(" or ")}`,
        prefixes,
      );
      driver.exec(
        `insert or ignore into "${SYNC_OUTBOX_TABLE}" (event_id, payload_json, envelope_json, pushed_at) ` +
          `select event_id, payload_json, '', null from "${SYNC_DEFERRED_TABLE}" where retry_after_ms is null`,
      );
    });
  };

  return {
    getMeta,
    setMeta,
    pullCursor,
    setPullCursor,
    pushCursor,
    relayEpoch,
    setRelayEpoch,
    clockHighWaterMark,
    setClockHighWaterMark,
    hasRelayHistory,
    resetRelaySyncState,
    resetOwnerSyncState,
  };
}

export type MetaStore = ReturnType<typeof createMetaStore>;
