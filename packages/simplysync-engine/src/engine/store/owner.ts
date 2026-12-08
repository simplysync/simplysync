import type { SchemaDefinition } from "../../engine-types.js";
import { SYNC_META_TABLE } from "../constants.js";
import type { EngineState } from "../state.js";
import type { MetaStore } from "./meta.js";
import type { RowStore } from "./rows.js";

// `_sync_meta` keys naming the owner whose rows this database holds, and an
// owner switch in flight. An on-disk contract shared with the Swift and Kotlin
// ports (docs/local-first/sync.md, "Identity at boot").
export const OWNER_KEY = "owner:id";
const OWNER_REPLACING_KEY = "owner:replacing";
const OWNER_REKEYING_KEY = "owner:rekeying";

/**
 * Which owner this database belongs to, and the durable markers that make
 * an owner switch crash-safe.
 * Reads `state.driver` at call time, so it no-ops before the driver opens.
 */
export function createOwnerStore(
  state: EngineState,
  schema: SchemaDefinition,
  meta: MetaStore,
  rows: RowStore,
) {
  const { getMeta, setMeta, hasRelayHistory } = meta;
  const { wipeLocalData } = rows;

  // Which owner's rows this database holds (docs/local-first/sync.md,
  // "Identity at boot"). Boot compares it with the credential it is about to
  // use, so a lost, corrupted or swapped credential cannot silently adopt
  // another owner's rows. `owner:replacing` / `owner:rekeying` name the owner a
  // credential write is moving to, written before that write: secure storage
  // and SQLite cannot share a transaction, and these let boot tell an
  // interrupted switch from a credential swapped underneath the rows.
  // Device-local: never exported, ignored on import.
  const ownerMarker = (): {
    owner: string | null;
    replacing: string | null;
    rekeying: string | null;
  } => ({
    owner: getMeta(OWNER_KEY),
    replacing: getMeta(OWNER_REPLACING_KEY),
    rekeying: getMeta(OWNER_REKEYING_KEY),
  });

  const clearOwnerSwitch = (): void => {
    state.driver?.exec(
      `delete from "${SYNC_META_TABLE}" where key in (?, ?)`,
      [OWNER_REPLACING_KEY, OWNER_REKEYING_KEY],
    );
  };

  // No transaction needed: a stop between the two leaves a switch marker
  // beside a marker that already matches, which the next boot clears.
  const setOwnerMarker = (ownerId: string): void => {
    setMeta(OWNER_KEY, ownerId);
    clearOwnerSwitch();
  };

  const markOwnerSwitch = (
    mode: "replacing" | "rekeying",
    ownerId: string,
  ): void => {
    const { driver } = state;
    if (!driver) return;
    // One switch at a time. A marker left by an earlier, abandoned switch to
    // the same owner must not decide how boot finishes this one: `replacing`
    // empties the database, `rekeying` keeps every row.
    driver.transaction(() => {
      clearOwnerSwitch();
      setMeta(
        mode === "replacing" ? OWNER_REPLACING_KEY : OWNER_REKEYING_KEY,
        ownerId,
      );
    });
  };

  // Evidence that a database without a marker (written before markers
  // existed) already belonged to an owner: app rows, or relay history.
  const holdsOwnerData = (): boolean => {
    const { driver } = state;
    if (!driver) return false;
    return (
      hasRelayHistory() ||
      Object.keys(schema).some(
        (table) => driver.select(`select 1 from "${table}" limit 1`).length > 0,
      )
    );
  };

  // Drop every row and all sync state in one transaction; `ownerId` (when
  // given) becomes the marker, so the empty database is claimed atomically.
  const replaceWithEmpty = (ownerId: string | null): void => {
    const { driver } = state;
    if (!driver) return;
    driver.transaction(() => {
      wipeLocalData();
      if (ownerId !== null) setMeta(OWNER_KEY, ownerId);
    });
  };

  return {
    ownerMarker,
    clearOwnerSwitch,
    setOwnerMarker,
    markOwnerSwitch,
    holdsOwnerData,
    replaceWithEmpty,
  };
}
