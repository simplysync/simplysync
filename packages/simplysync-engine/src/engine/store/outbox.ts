import { parseHlc } from "@simplysync/protocol";
import type { SchemaDefinition } from "../../engine-types.js";
import {
  OUTBOX_PUSH_BATCH,
  SYNC_META_TABLE,
  SYNC_OUTBOX_RELAY_TABLE,
  SYNC_OUTBOX_TABLE,
  SYNC_PURGE_TABLE,
} from "../constants.js";
import type { EngineState } from "../state.js";
import { pushCursorKey, backfillMarkerKey, type MetaStore } from "./meta.js";

/**
 * The send queue: pending events, per-relay delivery, pruning, new-relay
 * backfill, and the relay stream-purge queue.
 * Reads `state.driver` at call time, so it no-ops before the driver opens.
 */
export function createOutbox(
  state: EngineState,
  schema: SchemaDefinition,
  schemaVersion: number,
  meta: MetaStore,
) {
  const { getMeta, setMeta, pushCursor } = meta;

  // Whether an event id already sits in the outbox, whatever its state. The
  // write path asks this only for caller-supplied HLCs: an engine-minted one
  // is unique by construction, a supplied one is not.
  const hasQueuedEvent = (eventId: string): boolean =>
    (state.driver?.select(
      `select 1 from "${SYNC_OUTBOX_TABLE}" where event_id = ?`,
      [eventId],
    ).length ?? 0) > 0;

  const pendingOutboxCount = (): number => {
    const { driver } = state;
    if (!driver) return 0;
    return (
      driver.select<{ c: number }>(
        `select count(*) as c from "${SYNC_OUTBOX_TABLE}" where pushed_at is null`,
      )[0]?.c ?? 0
    );
  };

  // Insert the durable, plaintext-pending outbox marker for one replicated
  // event. Called from INSIDE the same `driver.transaction(...)` as the row
  // write it accompanies (see mutations.ts `mutate`/`batch`) so the
  // row and its marker commit — or roll back — together: if the process dies
  // before this line runs, the row write itself never committed either. No
  // encryption happens here (that's async; it would have to run outside any
  // transaction) — `envelope_json` starts '' and is filled in later by
  // `sealPendingOutbox` (relay/push.ts), before the event is ever pushed.
  const insertPendingOutboxEvent = (
    eventId: string,
    payloadJson: string,
  ): void => {
    const { driver } = state;
    if (!driver) return;
    driver.exec(
      `insert or ignore into "${SYNC_OUTBOX_TABLE}" (event_id, payload_json, envelope_json, pushed_at) values (?, ?, '', null)`,
      [eventId, payloadJson],
    );
  };

  // Queue an event this device PULLED from one relay for delivery to the
  // others, so every configured relay converges on the same log even though
  // relays never talk to each other. The envelope is already sealed by its
  // author, so it is stored as-is with no plaintext, `pushed_at` set (it has
  // reached a relay — it is not pending local work), and an acknowledgement
  // for the relay it came from so `claimPushBatch` sends it only to the rest.
  // `insert or ignore`: an event already queued (this device's own, or
  // forwarded from another relay earlier) only gains the acknowledgement.
  const insertForwardedEvent = (
    eventId: string,
    envelopeJson: string,
    sourceRelay: string,
    pulledAt: string,
  ): void => {
    const { driver } = state;
    if (!driver) return;
    driver.exec(
      `insert or ignore into "${SYNC_OUTBOX_TABLE}" (event_id, payload_json, envelope_json, pushed_at) values (?, null, ?, ?)`,
      [eventId, envelopeJson, pulledAt],
    );
    markOutboxDelivered(eventId, sourceRelay);
  };

  const listUnsealedOutbox = (): readonly {
    eventId: string;
    payloadJson: string;
  }[] => {
    const { driver } = state;
    if (!driver) return [];
    return driver
      .select<{ event_id: string; payload_json: string }>(
        `select event_id, payload_json from "${SYNC_OUTBOX_TABLE}" ` +
          `where envelope_json = '' and payload_json is not null ` +
          `order by event_id asc`,
      )
      .map((row) => ({ eventId: row.event_id, payloadJson: row.payload_json }));
  };

  // Idempotent via `and envelope_json = ''`: a row a concurrent pass already
  // sealed is skipped rather than re-encrypted under a second nonce.
  const sealOutboxEvent = (eventId: string, envelopeJson: string): void => {
    state.driver?.exec(
      `update "${SYNC_OUTBOX_TABLE}" set envelope_json = ? ` +
        `where event_id = ? and envelope_json = ''`,
      [envelopeJson, eventId],
    );
  };

  /**
   * The next push batch for one relay: sealed events that relay has not
   * acknowledged, oldest first, bounded by {@link OUTBOX_PUSH_BATCH}. A caller
   * handed a full batch must ask again — a full batch never means "drained".
   *
   * Selecting on the acknowledgement rows rather than a cursor is what lets a
   * lower-sorting cross-tab straggler still be delivered after the cursor moved
   * past it.
   */

  const claimPushBatch = (
    relay: string,
  ): readonly { eventId: string; envelopeJson: string }[] => {
    const { driver } = state;
    if (!driver) return [];
    return driver
      .select<{ event_id: string; envelope_json: string }>(
        `select outbox.event_id, outbox.envelope_json ` +
          `from "${SYNC_OUTBOX_TABLE}" as outbox ` +
          `where outbox.envelope_json != '' and not exists (` +
          `select 1 from "${SYNC_OUTBOX_RELAY_TABLE}" as delivery ` +
          `where delivery.event_id = outbox.event_id and delivery.relay = ?` +
          `) order by outbox.event_id asc limit ${OUTBOX_PUSH_BATCH}`,
        [relay],
      )
      .map((row) => ({
        eventId: row.event_id,
        envelopeJson: row.envelope_json,
      }));
  };

  /**
   * Record a whole batch as delivered to one relay, atomically: the per-relay
   * acknowledgements (the only delivery proof `pruneOutbox` trusts), the
   * `pushed_at` stamp, and that relay's push cursor.
   *
   * `pushed_at` means "reached at least one relay" — it drives the pending
   * count and the purge guard — so `coalesce` keeps the earliest and a re-push
   * to a second relay never resets it. The cursor advance is monotonic: a
   * straggler-only batch can end below the stored high-water mark.
   */

  const markOutboxDelivered = (eventId: string, relay: string): void => {
    state.driver?.exec(
      `insert or ignore into "${SYNC_OUTBOX_RELAY_TABLE}" (event_id, relay) values (?, ?)`,
      [eventId, relay],
    );
  };

  // The Outbox's five states — pending, sealed, pushed, acknowledged per relay,
  // pruned — all live in this file. relay.ts supplies only the two things the
  // Store cannot: the AES-GCM seal (async, and it needs the owner's identity)
  // and the HTTP round trip. So the `envelope_json = ''` sentinel that divides
  // pending from sealed never has to be understood outside this file.

  /** Rows still holding the plaintext-pending marker, oldest event id first. */

  const markBatchDelivered = (
    eventIds: readonly string[],
    relay: string,
    pushedAt: string,
  ): void => {
    const { driver } = state;
    if (!driver || eventIds.length === 0) return;
    driver.transaction(() => {
      for (const eventId of eventIds) {
        driver.exec(
          `update "${SYNC_OUTBOX_TABLE}" set pushed_at = coalesce(pushed_at, ?) where event_id = ?`,
          [pushedAt, eventId],
        );
        markOutboxDelivered(eventId, relay);
      }
      const last = eventIds[eventIds.length - 1]!;
      if (last > (pushCursor(relay) ?? "")) setMeta(pushCursorKey(relay), last);
    });
  };

  // Whether `base` already holds everything this device would send it: its
  // backfill ran and no event, sealed or still pending, awaits it.
  const relayCaughtUp = (base: string): boolean =>
    getMeta(backfillMarkerKey(base)) !== null &&
    listUnsealedOutbox().length === 0 &&
    claimPushBatch(base).length === 0;

  // Bound the outbox (a send queue, not an archive): drop an event only after
  // every currently configured relay has an exact acknowledgement for it.
  // Push cursors remain useful high-water marks and new-relay markers, but are
  // not delivery proof: a lower-sorting cross-tab event can arrive after a
  // cursor advanced. A relay added after pruning is handled by the current-row
  // backfill below. Returns rows pruned.
  const pruneOutbox = (relayBases: readonly string[]): number => {
    const { driver } = state;
    if (!driver || relayBases.length === 0) return 0;
    const bases = [...new Set(relayBases)];
    const placeholders = bases.map(() => "?").join(", ");
    const deliveredToEveryRelay =
      `select outbox.event_id from "${SYNC_OUTBOX_TABLE}" as outbox ` +
      `where outbox.pushed_at is not null and (` +
      `select count(distinct delivery.relay) from "${SYNC_OUTBOX_RELAY_TABLE}" as delivery ` +
      `where delivery.event_id = outbox.event_id and delivery.relay in (${placeholders})` +
      `) = ?`;
    const params = [...bases, bases.length];
    const count =
      driver.select<{ c: number }>(
        `select count(*) as c from (${deliveredToEveryRelay}) as delivered`,
        params,
      )[0]?.c ?? 0;
    if (count > 0) {
      driver.transaction(() => {
        driver.exec(
          `delete from "${SYNC_OUTBOX_TABLE}" where event_id in (${deliveredToEveryRelay})`,
          params,
        );
        driver.exec(
          `delete from "${SYNC_OUTBOX_RELAY_TABLE}" where event_id not in (` +
            `select event_id from "${SYNC_OUTBOX_TABLE}")`,
        );
        // A relay this device pushed to before but is not configured right now
        // could not have acknowledged what was just forgotten. Its push cursor
        // would otherwise vouch for it on re-add ("already seeded, skip the
        // backfill") and the relay would silently lack every event pruned
        // while it was away. Drop that vouching so re-adding it re-seeds; its
        // pull cursor stays, the relay's own log did not move.
        const pushPrefix = pushCursorKey("");
        const remembered = driver
          .select<{ key: string }>(
            `select key from "${SYNC_META_TABLE}" where key glob ?`,
            [`${pushPrefix}*`],
          )
          .map((row) => row.key.slice(pushPrefix.length));
        for (const base of remembered) {
          if (bases.includes(base)) continue;
          driver.exec(
            `delete from "${SYNC_META_TABLE}" where key in (?, ?)`,
            [pushCursorKey(base), backfillMarkerKey(base)],
          );
          driver.exec(
            `delete from "${SYNC_OUTBOX_RELAY_TABLE}" where relay = ?`,
            [base],
          );
        }
      });
    }
    return count;
  };

  // A relay added after older events were pruned still needs a complete copy of
  // the owner's current rows. Rebuild one canonical upsert per row from the
  // database once whenever that relay has not been initialized yet. Existing outbox rows
  // win via `insert or ignore`; rows learned from another device are included,
  // so a new redundant relay receives the whole owner state, not just this
  // device's recent edits. The separate marker matters when the database is
  // initially empty: a pull must not make the next sync echo every remotely
  // learned row back to the same relay just because no push cursor existed.
  const backfillOutboxForNewRelay = (base: string): number => {
    const { driver } = state;
    const marker = backfillMarkerKey(base);
    if (!driver || getMeta(marker) !== null) return 0;
    if (pushCursor(base) !== null) {
      setMeta(marker, "1");
      return 0;
    }
    const hasRows = Object.keys(schema).some(
      (table) => driver.select(`select 1 from "${table}" limit 1`).length > 0,
    );
    if (!hasRows) {
      setMeta(marker, "1");
      return 0;
    }
    let inserted = 0;
    driver.transaction(() => {
      for (const table of Object.keys(schema)) {
        const rows = driver.select<Record<string, unknown>>(
          `select * from "${table}"`,
        );
        for (const row of rows) {
          // The row's HLC becomes the event id, and a relay refuses a whole
          // push batch over one malformed id. A row that reached the table
          // without a canonical stamp (raw SQL, a legacy import) can only be
          // skipped here; queueing it would stall every later write behind it.
          if (
            typeof row.id !== "string" ||
            typeof row.updatedAt !== "string" ||
            parseHlc(row.updatedAt) === null
          ) {
            continue;
          }
          const before = driver.select<{ c: number }>(
            `select count(*) as c from "${SYNC_OUTBOX_TABLE}" where event_id = ?`,
            [row.updatedAt],
          )[0]?.c ?? 0;
          insertPendingOutboxEvent(
            row.updatedAt,
            JSON.stringify({
              schemaVersion,
              table,
              op: "upsert",
              rowId: row.id,
              hlc: row.updatedAt,
              value: row,
            }),
          );
          if (before === 0) inserted += 1;
        }
      }
      setMeta(marker, "1");
    });
    return inserted;
  };

  // --- Relay stream-purge queue (drained by relay.ts during sync) ------------

  const listPurgeQueue = (): Array<{
    table: string;
    rowId: string;
    ackedBases: string[];
  }> => {
    const { driver } = state;
    if (!driver) return [];
    return driver
      .select<{ table_name: string; row_id: string; acked_bases: string }>(
        `select table_name, row_id, acked_bases from "${SYNC_PURGE_TABLE}"`,
      )
      .map((row) => {
        let acked: string[] = [];
        try {
          const parsed = JSON.parse(row.acked_bases);
          if (Array.isArray(parsed)) acked = parsed.filter((b) => typeof b === "string");
        } catch {
          // Corrupt acked list reads as "no acks yet" — worst case a re-send,
          // and the endpoint is idempotent.
        }
        return { table: row.table_name, rowId: row.row_id, ackedBases: acked };
      });
  };

  const ackPurgeBase = (table: string, rowId: string, base: string) => {
    const { driver } = state;
    if (!driver) return;
    const row = driver.select<{ acked_bases: string }>(
      `select acked_bases from "${SYNC_PURGE_TABLE}" where table_name = ? and row_id = ?`,
      [table, rowId],
    )[0];
    if (!row) return;
    let acked: string[] = [];
    try {
      const parsed = JSON.parse(row.acked_bases);
      if (Array.isArray(parsed)) acked = parsed.filter((b) => typeof b === "string");
    } catch {
      /* treat as empty */
    }
    if (!acked.includes(base)) acked.push(base);
    driver.exec(
      `update "${SYNC_PURGE_TABLE}" set acked_bases = ? where table_name = ? and row_id = ?`,
      [JSON.stringify(acked), table, rowId],
    );
  };

  const dropPurgeEntry = (table: string, rowId: string) => {
    state.driver?.exec(
      `delete from "${SYNC_PURGE_TABLE}" where table_name = ? and row_id = ?`,
      [table, rowId],
    );
  };

  return {
    hasQueuedEvent,
    pendingOutboxCount,
    insertPendingOutboxEvent,
    insertForwardedEvent,
    listUnsealedOutbox,
    sealOutboxEvent,
    claimPushBatch,
    markOutboxDelivered,
    markBatchDelivered,
    relayCaughtUp,
    pruneOutbox,
    backfillOutboxForNewRelay,
    listPurgeQueue,
    ackPurgeBase,
    dropPurgeEntry,
  };
}
