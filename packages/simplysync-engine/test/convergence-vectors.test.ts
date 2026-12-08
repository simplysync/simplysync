// The shared convergence corpus (packages/simplysync-protocol/scripts/
// gen-vectors.ts): pre-sealed events and the tables every engine must end up
// with after pulling them. The Swift and Kotlin engines run the same corpus —
// see docs/local-first/native.md. The expectations are hand-written there, so
// a failure here means this engine broke a sync rule, not that the corpus
// needs regenerating.

import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { SyncEnvelope } from "@simplysync/protocol";

import vectors from "../../simplysync-protocol/test/vectors.json";
import { createSync, id, NonEmptyString, SqliteBoolean } from "../src/index";
import { SYNC_DEFERRED_TABLE } from "../src/engine/constants";
import { fakeRelay, memoryDriver, memoryStorage, settle } from "./support";

const schema = {
  todo: { id: id("Todo"), title: NonEmptyString, done: SqliteBoolean },
};

test("pulling the convergence corpus leaves exactly the expected tables", async () => {
  const { convergence } = vectors;
  const relay = fakeRelay();
  relay.events.push(...(convergence.envelopes as SyncEnvelope[]));

  const db = new Database(":memory:");
  const engine = createSync({
    createSqliteDriver: () => memoryDriver(db).driver,
    secureStorage: memoryStorage(),
    fetch: relay.fetch,
  })(schema, {
    name: "convergence-vectors",
    externalAppOwner: { id: "", mnemonic: convergence.recoveryKey, writeKey: "" },
    syncIntervalMs: 3_600_000,
  });
  await engine.ready;
  engine.setTransports([{ url: "http://relay.test" }]);
  await settle(engine);

  const rows = db
    .query('select id, title, done, isDeleted, updatedAt from "todo" order by id')
    .all();
  expect(rows).toEqual(convergence.expect.rows);

  const deferred = db
    .query(`select event_id from "${SYNC_DEFERRED_TABLE}" order by event_id`)
    .all()
    .map((row) => (row as { event_id: string }).event_id);
  // TypeScript also retains events whose unknown columns it may fill later.
  expect(deferred).toEqual(convergence.expect.deferredTypeScript);
});
