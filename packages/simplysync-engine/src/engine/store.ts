import { SYNC_SCHEMA_VERSION } from "@simplysync/protocol";
import type { SchemaDefinition, SyncEngineConfig } from "../engine-types.js";
import type { EngineState } from "./state.js";
import { createSchemaDdl } from "./store/ddl.js";
import { createInbox } from "./store/inbox.js";
import { createSyncLog } from "./store/log.js";
import { createMetaStore } from "./store/meta.js";
import { createOutbox } from "./store/outbox.js";
import { createOwnerStore } from "./store/owner.js";
import { createRowStore } from "./store/rows.js";
import { createSnapshotStore } from "./store/snapshot.js";

export * from "./clock.js";

export type Store = ReturnType<typeof createStore>;

/**
 * The local SQLite layer, assembled from one module per concern under
 * `store/`. Everything reads `state.driver` at call time, so it safely no-ops
 * before the driver is opened.
 */
export function createStore(
  state: EngineState,
  schema: SchemaDefinition,
  config: SyncEngineConfig,
  schemaVersion: number = SYNC_SCHEMA_VERSION,
) {
  const metaStore = createMetaStore(state);
  const rowStore = createRowStore(state, schema);
  // Raw `_sync_meta` access and row projection stay inside the store: callers
  // ask for facts (`pullCursor`, `applyLwwRow`), never spell keys or columns.
  const { getMeta: _getMeta, setMeta: _setMeta, ...meta } = metaStore;
  const { projectRow: _projectRow, ...rows } = rowStore;
  return {
    ...createSchemaDdl(state, schema, config),
    ...meta,
    ...rows,
    ...createOwnerStore(state, schema, metaStore, rowStore),
    ...createInbox(state),
    ...createOutbox(state, schema, schemaVersion, metaStore),
    ...createSnapshotStore(state, schema, metaStore, rowStore),
    ...createSyncLog(state),
  };
}
