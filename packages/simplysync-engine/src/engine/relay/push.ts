import { deriveStreamId, encryptPayload } from "@simplysync/protocol";
import type { EngineState } from "../state.js";
import type { Store } from "../store.js";
import { type RuntimeSyncPayload } from "../schema-version.js";
import { httpError, classifyError } from "./errors.js";

// Matches the relays' MAX_STREAMS_PER_COMPACT bound (wire limit, like
// MAX_EVENTS_PER_PUSH for push).
const COMPACT_STREAMS_BATCH = 1000;

/**
 * The outbound half of a sync pass: seal pending outbox events (encrypt),
 * push them to a relay, and drain the relay stream-purge queue.
 */
export function createRelayPush(
  state: EngineState,
  store: Store,
  fetchImpl: typeof fetch,
) {
  // Encrypt every outbox row still holding the durable, plaintext-pending
  // marker written atomically by the write path (see store/outbox.ts
  // `insertPendingOutboxEvent`) — identified by `envelope_json = ''` — and
  // fill in its real envelope. Run at the start of every `sync()` (so it also
  // covers boot: a crash between a write and its seal is repaired by the very
  // first sync call) and BEFORE any push, so a relay only ever sees sealed
  // envelopes. Idempotent: the `and envelope_json = ''` in the update means a
  // row already sealed by a previous call (or a concurrent one) is simply
  // skipped, never re-encrypted. One bad row (e.g. a corrupt payload_json)
  // surfaces via state.setError and is skipped rather than blocking the rest.
  const sealPendingOutbox = async (): Promise<void> => {
    const { identity, driver } = state;
    if (!identity || !driver) return;
    for (const row of store.listUnsealedOutbox()) {
      try {
        const payload = JSON.parse(row.payloadJson) as RuntimeSyncPayload;
        const envelope = await encryptPayload(
          identity,
          { eventId: row.eventId, deviceId: state.deviceId },
          payload,
        );
        // The owner changed during the await (re-key keeps rows, so the new
        // owner's backfill reuses these event ids). An envelope sealed for the
        // old owner must never fill one of its rows.
        if (state.identity !== identity) return;
        store.sealOutboxEvent(row.eventId, JSON.stringify(envelope));
      } catch (caught) {
        state.setError({
          type: "SealError",
          message: caught instanceof Error ? caught.message : String(caught),
        });
      }
    }
  };

  const pushOutbox = async (baseUrl: string): Promise<number> => {
    const { identity, driver } = state;
    if (!identity || !driver) return 0;
    const maxBytes = 4 * 1024 * 1024;
    const prefix = `{"ownerId":${JSON.stringify(identity.ownerId)},"events":[`;
    const suffix = "]}";
    const utf8 = new TextEncoder();
    let bytes = utf8.encode(prefix + suffix).length;
    const events: Array<ReturnType<typeof store.claimPushBatch>[number]> = [];
    for (const event of store.claimPushBatch(baseUrl)) {
      const size = utf8.encode(event.envelopeJson).length;
      const nextBytes = bytes + size + (events.length === 0 ? 0 : 1);
      if (nextBytes > maxBytes) {
        if (events.length > 0) break;
        throw Object.assign(new Error(
          `Event ${event.eventId} exceeds the 4 MiB relay push limit. Reduce the size of the local record before syncing.`,
        ), { kind: "payloadTooLarge" });
      }
      events.push(event);
      bytes = nextBytes;
    }
    if (events.length === 0) return 0;
    while (true) {
      const response = await fetchImpl(`${baseUrl}/v1/events`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${identity.relayAuth}`,
          "Content-Type": "application/json",
        },
        body: prefix + events.map((event) => event.envelopeJson).join(",") + suffix,
      });
      if (state.identity !== identity) return 0;
      if (response.ok) break;
      const error = await httpError("push", response);
      if (classifyError(error).kind !== "payloadTooLarge") throw error;
      if (events.length === 1) {
        throw Object.assign(new Error(
          `Event ${events[0]!.eventId} exceeds the relay's event size limit. This event is still queued locally.`,
        ), { kind: "payloadTooLarge", status: 413 });
      }
      // A relay with a lower configured request cap, or an individually
      // oversized event, rejected the entire batch. Confirm a smaller prefix.
      events.length = Math.floor(events.length / 2);
    }
    // The owner changed while this request was in flight (restore/reset wiped
    // the outbox). Recording delivery now would write the OLD owner's push
    // cursor into the NEW owner's metadata, which skips its first backfill.
    if (state.identity !== identity) return 0;
    store.markBatchDelivered(
      events.map((e) => e.eventId),
      baseUrl,
      new Date().toISOString(),
    );
    return events.length;
  };

  // Ask one relay to drop every event of the given (already locally-purged)
  // streams. Idempotent on the relay; ok=false means "retry next sync".
  const postCompactStreams = async (
    base: string,
    streamIds: readonly string[],
  ): Promise<boolean> => {
    const { identity } = state;
    if (!identity) return false;
    const response = await fetchImpl(`${base}/v1/streams/compact`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${identity.relayAuth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ownerId: identity.ownerId, streamIds }),
    });
    return response.ok;
  };

  // Drain the durable stream-purge queue (_sync_purge, written atomically by
  // the store's hard deletes): derive each purged row's streamId — possible
  // only because the queue kept the (table, rowId) plaintext; the row itself
  // is gone — and tell every configured relay to drop that stream. A relay
  // base is recorded per-row as it acks; the row leaves the queue once every
  // currently-configured relay has acked, so relays added mid-drain (or a
  // relay that was down) are retried on later syncs. Failures never throw:
  // purging is space reclamation, not sync correctness.
  const drainPurgeQueue = async (bases: string[], readOnlyRelays: Set<string>): Promise<void> => {
    const { identity, driver } = state;
    if (!identity || !driver) return;
    const entries = store.listPurgeQueue();
    if (entries.length === 0) return;
    // No relay to notify, or an identity without a streamKey can't name
    // streams (its events were pushed untagged and are unreachable by
    // stream-compaction anyway) — the queue has nothing actionable.
    if (bases.length === 0 || !identity.streamKey) {
      for (const e of entries) store.dropPurgeEntry(e.table, e.rowId);
      return;
    }
    const streamKey = identity.streamKey;
    const withIds = await Promise.all(
      entries.map(async (e) => ({
        ...e,
        streamId: await deriveStreamId(streamKey, e.table, e.rowId),
      })),
    );
    for (const base of bases) {
      if (readOnlyRelays.has(base)) continue;
      const pending = withIds.filter((e) => !e.ackedBases.includes(base));
      for (let i = 0; i < pending.length; i += COMPACT_STREAMS_BATCH) {
        const batch = pending.slice(i, i + COMPACT_STREAMS_BATCH);
        let ok = false;
        try {
          ok = await postCompactStreams(
            base,
            batch.map((e) => e.streamId),
          );
        } catch {
          ok = false; // network-level failure — retry on a later sync
        }
        if (!ok) {
          store.appendSyncLog({
            relay: base,
            phase: "purge",
            result: "fail",
            message: `stream compaction not acked (${batch.length} streams)`,
          });
          break; // don't hammer a failing relay with the remaining batches
        }
        for (const e of batch) {
          store.ackPurgeBase(e.table, e.rowId, base);
          e.ackedBases.push(base);
        }
      }
    }
    for (const e of withIds) {
      if (bases.every((b) => e.ackedBases.includes(b))) {
        store.dropPurgeEntry(e.table, e.rowId);
      }
    }
  };

  return { sealPendingOutbox, pushOutbox, drainPurgeQueue };
}
