import { SYNC_DEFERRED_TABLE, SYNC_SEEN_TABLE } from "../constants.js";
import type { EngineState } from "../state.js";

/**
 * Arriving-event bookkeeping: the Seen set and the deferred-event queue.
 * Reads `state.driver` at call time, so it no-ops before the driver opens.
 */
export function createInbox(state: EngineState) {
  // The Seen set: which relay-delivered events this device has already
  // processed. It is what makes a re-pull free and a duplicate within one page
  // harmless. Safe to prune from the oldest end — the pull cursor only
  // advances, so pruned ids are not re-delivered, and apply is idempotent
  // under last-writer-wins even if one were.
  const hasSeenEvent = (eventId: string): boolean =>
    (state.driver?.select(
      `select 1 from "${SYNC_SEEN_TABLE}" where event_id = ?`,
      [eventId],
    ).length ?? 0) > 0;

  const markEventSeen = (eventId: string): void => {
    state.driver?.exec(
      `insert or ignore into "${SYNC_SEEN_TABLE}" (event_id) values (?)`,
      [eventId],
    );
  };

  const pruneSeen = (cap: number): void => {
    const { driver } = state;
    if (!driver) return;
    const count =
      driver.select<{ c: number }>(
        `select count(*) as c from "${SYNC_SEEN_TABLE}"`,
      )[0]?.c ?? 0;
    if (count <= cap) return;
    driver.exec(
      `delete from "${SYNC_SEEN_TABLE}" where event_id not in ` +
        `(select event_id from "${SYNC_SEEN_TABLE}" order by event_id desc limit ?)`,
      [cap],
    );
  };

  const deferRemoteEvent = (
    eventId: string,
    payloadJson: string,
    retryAfterMs: number | null = null,
  ): void => {
    state.driver?.exec(
      `insert or replace into "${SYNC_DEFERRED_TABLE}" ` +
        `(event_id, payload_json, retry_after_ms) values (?, ?, ?)`,
      [eventId, payloadJson, retryAfterMs],
    );
  };

  const listOpaqueDeferredEvents = (
    afterEventId: string | null,
    limit: number,
  ): Array<{
    eventId: string;
    payloadJson: string;
  }> => {
    if (!state.driver) return [];
    const afterClause = afterEventId === null ? "" : " and event_id > ?";
    const args = afterEventId === null ? [limit] : [afterEventId, limit];
    return state.driver
      .select<{ event_id: string; payload_json: string }>(
        `select event_id, payload_json from "${SYNC_DEFERRED_TABLE}" ` +
          `where retry_after_ms is null${afterClause} ` +
          `order by event_id asc limit ?`,
        args,
      )
      .map((row) => ({
        eventId: row.event_id,
        payloadJson: row.payload_json,
      }));
  };

  const listDueDeferredEvents = (
    nowMs: number,
    limit: number,
  ): Array<{
    eventId: string;
    payloadJson: string;
  }> => {
    if (!state.driver) return [];
    return state.driver
      .select<{ event_id: string; payload_json: string }>(
        `select event_id, payload_json from "${SYNC_DEFERRED_TABLE}" ` +
          `where retry_after_ms is not null and retry_after_ms <= ? ` +
          `order by retry_after_ms asc, event_id asc limit ?`,
        [nowMs, limit],
      )
      .map((row) => ({
        eventId: row.event_id,
        payloadJson: row.payload_json,
      }));
  };

  const dropDeferredEvent = (eventId: string): void => {
    state.driver?.exec(
      `delete from "${SYNC_DEFERRED_TABLE}" where event_id = ?`,
      [eventId],
    );
  };

  return {
    hasSeenEvent,
    markEventSeen,
    pruneSeen,
    deferRemoteEvent,
    listOpaqueDeferredEvents,
    listDueDeferredEvents,
    dropDeferredEvent,
  };
}
