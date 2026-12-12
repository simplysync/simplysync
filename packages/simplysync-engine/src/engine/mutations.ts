import { compareHlc, SYNC_SCHEMA_VERSION } from "@simplysync/protocol";
import {
  sqliteFalse,
  sqliteTrue,
  type Id,
  type SqliteBoolean,
} from "../type.js";
import type {
  BatchResult,
  MutationOptions,
  MutationResult,
  SchemaDefinition,
} from "../engine-types.js";
import { createId } from "./ids.js";
import type { QueryCache } from "./query-cache.js";
import type { RelaySync } from "./relay.js";
import type { EngineState } from "./state.js";
import type { Clock, Store } from "./store.js";

export type Mutations = ReturnType<typeof createMutations>;

/**
 * The local write path. `mutate` validates + merges a row, then — in the SAME
 * transaction — writes the row and inserts its durable, plaintext-pending
 * outbox marker (see store.ts `insertPendingOutboxEvent`), so a row is never
 * committed without a way to eventually replicate it, even if the process
 * dies immediately after. Encryption is deferred to the async seal step
 * (relay.ts `sealPendingOutbox`, run before every push) since it can't happen
 * inside a synchronous transaction. `insert`/`update`/`upsert` are the three
 * modes.
 */
export function createMutations(
  state: EngineState,
  store: Store,
  clock: Clock,
  queryCache: QueryCache,
  relay: RelaySync,
  schema: SchemaDefinition,
  schemaVersion: number = SYNC_SCHEMA_VERSION,
  maxEventBytes: number = 256 * 1024,
) {
  // The driver is open before boot settles the identity, so a write must also
  // wait for that: until then it could land in a database whose credential
  // boot is about to refuse.
  const writeBlocked = (): string | null =>
    state.refusal?.message ?? (state.schemaReady ? null : "Database not ready.");

  // Reject a write whose encrypted event would exceed the relay's per-event cap
  // AT WRITE TIME, so it never enters the outbox. Otherwise the relay 413s it on
  // every push and it head-of-line-blocks every later write behind it (a
  // permanent stall reported, misleadingly, as "quota exceeded"). Estimate the
  // envelope from the plaintext: AES-GCM ciphertext is plaintext + a 16-byte
  // tag, base64 inflates 4/3, plus a fixed allowance for the nonce + header.
  const eventTooLargeMessage = (payloadJson: string): string | null => {
    const payloadBytes = new TextEncoder().encode(payloadJson).length;
    const estimated = Math.ceil(((payloadBytes + 16) * 4) / 3) + 512;
    if (estimated <= maxEventBytes) return null;
    return (
      `Event is too large to sync (~${estimated} bytes, limit ${maxEventBytes}). ` +
      "A large JSON column is the usual cause — use the blob API for large values."
    );
  };
  // A validated, merged row ready to write. Splitting "prepare" (pure-ish:
  // validate + merge + stamp the HLC) from "write" lets `batch` prepare every
  // op up front and fail atomically before touching the database.
  interface PreparedRow {
    readonly table: string;
    readonly id: string;
    readonly hlc: string;
    readonly merged: Record<string, unknown>;
    readonly expectedUpdatedAt?: string;
    readonly expectedDeleted: boolean;
  }

  const prepareRow = (
    table: string,
    values: Record<string, unknown>,
    mode: "insert" | "update" | "upsert" | "delete" | "restore",
    expectedUpdatedAt?: string,
    expectedDeleted: boolean = false,
  ): { ok: true; prepared: PreparedRow } | { ok: false; message: string } => {
    const { driver } = state;
    if (!driver) return { ok: false, message: "Database not ready." };
    if (!(table in schema))
      return { ok: false, message: `Unknown table: ${table}` };

    let id: Id;
    if ("id" in values) {
      if (typeof values.id !== "string" || values.id.length === 0) {
        return { ok: false, message: `${table}.id: Expected a non-empty id string.` };
      }
      id = values.id;
    } else {
      id = createId();
    }
    const existing =
      mode === "insert"
        ? null
        : driver.select<Record<string, unknown>>(
            `select * from "${table}" where id = ?`,
            [id],
          )[0] ?? null;

    if (mode === "update" && !existing)
      return { ok: false, message: `Row not found: ${id}` };

    const { row, error: coerceError } = store.coerceValues(table, {
      ...values,
      id,
    });
    if (coerceError) return { ok: false, message: coerceError };

    // `delete` is a soft delete: force the tombstone flag so the deletion
    // replicates and wins LWW (a hard local delete would resurrect from a peer
    // on the next pull). Idempotent — deleting a row that isn't local yet still
    // writes a tombstone that supersedes the row when it arrives.
    if (mode === "delete") row.isDeleted = sqliteTrue;
    else if (mode === "restore") row.isDeleted = sqliteFalse;
    else if ("isDeleted" in values) {
      if (values.isDeleted !== 0 && values.isDeleted !== 1) {
        return {
          ok: false,
          message: `${table}.isDeleted: Expected a SQLite boolean (0 or 1).`,
        };
      }
      row.isDeleted = values.isDeleted;
    }

    if ("updatedAt" in values && typeof values.updatedAt !== "string") {
      return {
        ok: false,
        message: `${table}.updatedAt: Expected a valid SimplySync HLC.`,
      };
    }
    const providedUpdatedAt = values.updatedAt as string | undefined;
    let hlc: string;
    if (providedUpdatedAt !== undefined) {
      if (!clock.observeHlc(providedUpdatedAt)) {
        return {
          ok: false,
          message: "updatedAt must be a valid, non-future SimplySync HLC.",
        };
      }
      // A caller-supplied stamp bypasses the clock, so it can sort at or below
      // the row's current version. Peers would keep their copy under
      // last-writer-wins while this device overwrote its own — and the next
      // ordinary edit here would re-stamp the regressed values and replicate
      // them. Equal is refused too: the outbox is keyed by HLC, so the event
      // would be dropped while its row committed. Read the version regardless
      // of mode — insert also overwrites an existing row.
      const current =
        driver.select<{ updatedAt: string | null }>(
          `select "updatedAt" from "${table}" where id = ?`,
          [id],
        )[0]?.updatedAt ?? null;
      if (current !== null && compareHlc(current, providedUpdatedAt) >= 0) {
        return {
          ok: false,
          message: `${table}.updatedAt: must be newer than the row's current version.`,
        };
      }
      if (store.hasQueuedEvent(providedUpdatedAt)) {
        return {
          ok: false,
          message: `${table}.updatedAt: collides with an event already queued for sync.`,
        };
      }
      hlc = providedUpdatedAt;
    } else {
      hlc = clock.nextHlc();
    }
    if ("createdAt" in values && typeof values.createdAt !== "string") {
      return {
        ok: false,
        message: `${table}.createdAt: Expected a string.`,
      };
    }
    const providedCreatedAt = values.createdAt as string | undefined;
    const merged: Record<string, unknown> = {
      ...(existing ?? {}),
      ...row,
      id,
      updatedAt: hlc,
      // Keep the existing createdAt on update; allow callers (demo data, legacy
      // import) to backfill a date-appropriate createdAt on insert; otherwise
      // stamp now.
      createdAt:
        (existing?.createdAt as string | undefined) ??
        providedCreatedAt ??
        new Date().toISOString(),
      isDeleted:
        (row.isDeleted as SqliteBoolean | undefined) ??
        (existing?.isDeleted as SqliteBoolean | undefined) ??
        sqliteFalse,
    };

    return {
      ok: true,
      prepared: { table, id, hlc, merged, expectedUpdatedAt, expectedDeleted },
    };
  };

  const assertExpectedVersion = (row: PreparedRow): void => {
    if (row.expectedUpdatedAt === undefined) return;
    const { driver } = state;
    if (!driver) throw new Error("Database not ready.");
    const current =
      driver.select<Record<string, unknown>>(
        `select "updatedAt", "isDeleted" from "${row.table}" where "id" = ?`,
        [row.id],
      )[0] ?? null;
    if (
      current?.updatedAt !== row.expectedUpdatedAt ||
      current.isDeleted !==
        (row.expectedDeleted ? sqliteTrue : sqliteFalse)
    ) {
      throw new Error(
        `Write conflict: ${row.table}/${row.id} changed or was deleted.`,
      );
    }
  };

  // The plaintext event a PreparedRow replicates — same shape the old async
  // `enqueue` encrypted, minus the encryption. `op` is always "upsert": a soft
  // delete is represented by `isDeleted` inside `value`, not a distinct sync
  // op (mirrors the apply side, which never reads `payload.op`).
  const buildOutboxPayload = (row: PreparedRow): string =>
    JSON.stringify({
      schemaVersion,
      table: row.table,
      op: "upsert" as const,
      rowId: row.id,
      hlc: row.hlc,
      value: row.merged,
    });

  const mutate = (
    table: string,
    values: Record<string, unknown>,
    mode: "insert" | "update" | "upsert" | "delete" | "restore",
    options?: MutationOptions,
  ): MutationResult => {
    const { driver } = state;
    const blocked = writeBlocked();
    if (blocked || !driver) return { ok: false, error: { message: blocked ?? "Database not ready." } };

    const prep = prepareRow(
      table,
      values,
      mode,
      options?.expectedUpdatedAt,
      options?.expectedDeleted === true,
    );
    if (!prep.ok) return { ok: false, error: { message: prep.message } };
    const { id, merged } = prep.prepared;
    const local = options?.local === true;
    const payloadJson = buildOutboxPayload(prep.prepared);
    // Only replicated (non-local) writes hit a relay's per-event cap.
    if (!local) {
      const tooLarge = eventTooLargeMessage(payloadJson);
      if (tooLarge) return { ok: false, error: { message: tooLarge } };
    }

    try {
      driver.transaction(() => {
        assertExpectedVersion(prep.prepared);
        store.writeRow(table, merged);
        // Atomic with the row write: if this insert throws, the whole
        // transaction (including the row write above) rolls back, so a
        // committed non-local row always has a pending-or-sealed outbox row.
        if (!local) {
          store.insertPendingOutboxEvent(prep.prepared.hlc, payloadJson);
        }
      });
    } catch (caught) {
      return {
        ok: false,
        error: {
          message: caught instanceof Error ? caught.message : String(caught),
        },
      };
    }

    // Local-only writes (e.g. a streaming AI reply, see MutationOptions.local)
    // skip the outbox + push so peers aren't flooded with soon-superseded
    // events. The row is already persisted above and queries refresh below, so
    // the local UI is fully up to date — only replication waits for a normal
    // (committing) write to the same row.
    //
    // Otherwise kick a sync so the pending outbox row gets sealed (encrypted)
    // and pushed promptly. Attempted even with no relay configured yet, so the
    // row doesn't sit unencrypted at rest indefinitely; `relay.sync()` itself
    // no-ops the network push/pull when there's nothing to push to, but still
    // runs the seal step (see relay.ts `sealPendingOutbox`).
    driver.replica?.committed([payloadJson], local);
    if (!local) void relay.sync().catch(() => undefined);
    queryCache.refreshQueries([table]);
    options?.onComplete?.();
    return { ok: true, value: { id } };
  };

  // Write many rows at once. Atomic: every op is validated + merged first, so a
  // single invalid op aborts the whole batch before anything is written. On
  // success all rows are written in ONE SQLite transaction, each affected table
  // is refreshed ONCE (not once per row — reactive queries re-run a single
  // time), and replication fires a single sync. Bulk-seed a todo list, import a
  // chat history, or persist several AI-generated items in one shot.
  //
  // Each op is prepared against the pre-batch database state (no intra-batch
  // read-your-writes); for writes that depend on an earlier op in the same
  // batch, use separate calls. `mode` defaults to "upsert".
  const batch = (
    ops: ReadonlyArray<{
      table: string;
      values: Record<string, unknown>;
      mode?: "insert" | "update" | "upsert" | "delete";
      expectedUpdatedAt?: string;
    }>,
    options?: MutationOptions,
  ): BatchResult => {
    const { driver } = state;
    const blocked = writeBlocked();
    if (blocked || !driver) return { ok: false, error: { message: blocked ?? "Database not ready." } };

    const prepared: PreparedRow[] = [];
    for (const op of ops) {
      const prep = prepareRow(
        op.table,
        op.values,
        op.mode ?? "upsert",
        op.expectedUpdatedAt,
      );
      if (!prep.ok)
        return { ok: false, error: { message: prep.message } };
      prepared.push(prep.prepared);
    }
    const local = options?.local === true;
    const payloads = prepared.map(buildOutboxPayload);
    // Engine-minted HLCs are unique by construction; caller-supplied ones are
    // not, and two ops sharing one would leave a single outbox event for two
    // row writes. Refuse before anything is written, like every other batch
    // validation failure.
    if (new Set(prepared.map((r) => r.hlc)).size !== prepared.length) {
      return {
        ok: false,
        error: { message: "updatedAt: two ops in one batch share an HLC." },
      };
    }
    // Fail the whole batch before any write if any replicated event is too
    // large (matches batch's prepare-then-fail-atomically design).
    if (!local) {
      for (const payloadJson of payloads) {
        const tooLarge = eventTooLargeMessage(payloadJson);
        if (tooLarge) return { ok: false, error: { message: tooLarge } };
      }
    }

    try {
      driver.transaction(() => {
        for (const [i, row] of prepared.entries()) {
          assertExpectedVersion(row);
          store.writeRow(row.table, row.merged);
          if (!local) {
            store.insertPendingOutboxEvent(row.hlc, payloads[i]!);
          }
        }
      });
    } catch (caught) {
      return {
        ok: false,
        error: {
          message: caught instanceof Error ? caught.message : String(caught),
        },
      };
    }

    // One sync for the whole batch, same fire-and-forget seal+push as `mutate`.
    if (prepared.length > 0) driver.replica?.committed(payloads, local);
    if (!local && prepared.length > 0) void relay.sync().catch(() => undefined);
    queryCache.refreshQueries([...new Set(prepared.map((r) => r.table))]);
    options?.onComplete?.();
    return { ok: true, ids: prepared.map((r) => r.id) };
  };

  return { mutate, batch };
}
