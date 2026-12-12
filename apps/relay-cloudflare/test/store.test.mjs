// Exercise the store without workerd. Record parameter counts in a stub and
// run cursor, pagination and accounting SQL against the real migrations.

import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  D1_MAX_BOUND_IDS,
  chargeableBytes,
  chunked,
  reserveSeqRange,
  pushEvents,
  listEvents,
  readConfig,
} from "../src/store.ts";

/**
 * A D1Database stub that records every statement it is handed. `respond` is
 * given the SQL and its bound parameters and returns whatever that statement's
 * result should be.
 */
function stubDb(respond) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          const result = () => respond(sql, params);
          return {
            all: async () => result(),
            first: async () => result(),
            run: async () => result(),
          };
        },
      };
    },
  };
}

const events = (count, bytes = 10) =>
  Array.from({ length: count }, (_, i) => ({
    event: { eventId: `event-${i}` },
    json: "{}",
    bytes,
  }));

test("chunked splits exactly at the D1 bound-parameter ceiling", () => {
  const sizes = (count) =>
    chunked(Array.from({ length: count }, (_, i) => i)).map((c) => c.length);

  assert.deepEqual(sizes(0), []);
  assert.deepEqual(sizes(1), [1]);
  assert.deepEqual(sizes(D1_MAX_BOUND_IDS), [D1_MAX_BOUND_IDS]);
  assert.deepEqual(sizes(D1_MAX_BOUND_IDS + 1), [D1_MAX_BOUND_IDS, 1]);
  assert.deepEqual(sizes(D1_MAX_BOUND_IDS * 2), [
    D1_MAX_BOUND_IDS,
    D1_MAX_BOUND_IDS,
  ]);
  assert.deepEqual(sizes(D1_MAX_BOUND_IDS * 2 + 1), [
    D1_MAX_BOUND_IDS,
    D1_MAX_BOUND_IDS,
    1,
  ]);

  // Nothing is dropped or duplicated on the way through.
  const items = Array.from({ length: 205 }, (_, i) => i);
  assert.deepEqual(chunked(items).flat(), items);
});

test("chargeableBytes keeps every statement under the bound-parameter ceiling", async () => {
  const db = stubDb(() => ({ results: [] }));
  const count = D1_MAX_BOUND_IDS * 2 + 1;

  const bytes = await chargeableBytes(db, "owner", events(count));

  assert.equal(bytes, count * 10, "nothing stored yet, so everything is new");
  assert.equal(db.calls.length, 3, "one statement per chunk");
  for (const call of db.calls) {
    // ownerId + the chunk's ids, and the placeholder count has to match.
    assert.ok(call.params.length <= D1_MAX_BOUND_IDS + 1);
    assert.equal(
      call.sql.split("?").length - 1,
      call.params.length,
      "a placeholder for every bound parameter",
    );
  }
});

test("chargeableBytes charges only for events the relay does not already hold", async () => {
  // The invariant behind an idempotent retry: a re-push of stored events must
  // cost nothing, even for an owner sitting exactly at its cap.
  const stored = new Set(["event-0", "event-1", "event-90"]);
  const db = stubDb((_sql, params) => ({
    results: params
      .slice(1)
      .filter((id) => stored.has(id))
      .map((id) => ({ event_id: id })),
  }));

  const all = events(100);
  assert.equal(await chargeableBytes(db, "owner", all), (100 - 3) * 10);
  assert.equal(await chargeableBytes(db, "owner", []), 0);
  assert.equal(db.calls.length, 2, "an empty push asks D1 nothing");
});

test("reserveSeqRange hands consecutive pushes disjoint, monotonic, time-anchored ranges", async () => {
  // Models the statement: `set value = max(value, now) + count returning value`.
  let counter = 0;
  const db = stubDb((_sql, [now, by]) => {
    counter = Math.max(counter, now) + by;
    return { value: counter };
  });

  const before = Date.now();
  const first = await reserveSeqRange(db, 3);
  const second = await reserveSeqRange(db, 2);

  // base is exclusive, high inclusive: the rows a push inserts are the ones
  // with base < seq <= high, which is what the usage subquery sums.
  assert.equal(first.high - first.base, 3);
  assert.equal(second.high - second.base, 2);
  // Disjoint, not necessarily abutting: if the clock moved past first.high
  // between the two pushes, the second jumps to the new time and leaves a gap,
  // which is harmless (a cursor only needs seq to grow).
  assert.ok(second.base >= first.high, "consecutive pushes never overlap");
  // A fresh counter starts at the push time, never 0: a rebuilt relay must
  // number events above every cursor an earlier incarnation handed out.
  assert.ok(first.base >= before, `first seq ${first.base} is not anchored to now`);

  // An empty batch reserves nothing but still names a valid, empty range.
  const empty = await reserveSeqRange(db, 0);
  assert.equal(empty.base, empty.high);
  assert.ok(empty.base >= second.high);
});

test("reserveSeqRange packs pushes back to back while the counter leads the clock", async () => {
  // A burst faster than 1 event/ms pushes the counter ahead of wall-clock time;
  // then max(value, now) keeps the counter and the ranges abut exactly.
  let counter = Date.now() + 3_600_000;
  const db = stubDb((_sql, [now, by]) => {
    counter = Math.max(counter, now) + by;
    return { value: counter };
  });

  const first = await reserveSeqRange(db, 3);
  const second = await reserveSeqRange(db, 2);
  assert.equal(second.base, first.high, "consecutive pushes abut");
});

test("reserveSeqRange with no counter row still yields an empty-safe range", async () => {
  // A relay whose relay_meta row is missing must not hand out seq 0 twice or
  // charge an unbounded range; the fallback collapses to base = high.
  const db = stubDb(() => null);
  assert.deepEqual(await reserveSeqRange(db, 4), { base: 0, high: 4 });
});

// Model D1's transaction boundary, including the ability for another request
// to run between two calls to D1. Keep each batch synchronous once it starts.
function localRelay(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrations = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter((n) => n.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
  sqlite.exec("insert into owners(owner_id, relay_auth_hash, created_at) values ('owner','hash','now')");
  function prepare(sql, params = []) {
    const stmt = sqlite.prepare(sql);
    return {
      bind: (...values) => prepare(sql, values),
      first: () => stmt.get(...params) ?? null,
      all: () => ({ results: stmt.all(...params) }),
      execute() {
        const results = stmt.all(...params);
        const meta = sqlite.prepare("select changes() as changes").get();
        return { results, meta };
      },
    };
  }
  const DB = {
    prepare,
    async batch(statements) {
      sqlite.exec("begin");
      try {
        const results = statements.map((s) => s.execute());
        sqlite.exec("commit");
        return results;
      } catch (error) {
        sqlite.exec("rollback");
        throw error;
      }
    },
  };
  return { DB, sqlite };
}

function prepared(eventId) {
  const event = { ownerId: "owner", deviceId: "device", eventId, createdAt: "now" };
  const json = JSON.stringify(event);
  return { event, json, bytes: Buffer.byteLength(json) };
}

test("a pull between concurrent commits never skips the slower push", async (t) => {
  const env = localRelay(t);
  const cfg = readConfig({});
  const a = prepared("a");
  const b = prepared("b");
  let first;
  // Let B commit and let a reader advance just before A publishes its rows.
  const delayed = {
    DB: {
      ...env.DB,
      async batch(statements) {
        assert.equal((await pushEvents(env, cfg, "owner", 0, [b])).accepted, 1);
        first = await listEvents(env, "owner", "", 10, 1000);
        return env.DB.batch(statements);
      },
    },
  };
  const result = await pushEvents(delayed, cfg, "owner", 0, [a, b]);
  assert.deepEqual(result, { ok: true, accepted: 1, duplicate: 1 });
  assert.deepEqual(first.events, [b.event]);
  const next = await listEvents(env, "owner", first.nextCursor, 10, 1000);
  assert.deepEqual(next.events, [a.event]);
  assert.equal(env.sqlite.prepare("select stored_bytes from owners").get().stored_bytes, a.bytes + b.bytes);
});

test("a repeated new id fits a quota of one envelope", async (t) => {
  const env = localRelay(t);
  const a = prepared("a");
  const cfg = { ...readConfig({}), maxOwnerBytes: a.bytes, maxTotalBytes: a.bytes };
  assert.deepEqual(await pushEvents(env, cfg, "owner", 0, [a, a]), {
    ok: true, accepted: 1, duplicate: 1,
  });
  assert.equal(env.sqlite.prepare("select stored_bytes from owners").get().stored_bytes, a.bytes);
});

test("D1 returns only the envelopes needed for each byte-limited page", async (t) => {
  const env = localRelay(t);
  const batch = ["a", "b", "c", "d"].map(prepared);
  await pushEvents(env, readConfig({}), "owner", 0, batch);
  const counts = [];
  const execute = env.DB.batch;
  env.DB.batch = async (statements) => {
    const results = await execute(statements);
    counts.push(results[0].results.length);
    return results;
  };
  const first = await listEvents(env, "owner", "", 10, batch[0].bytes + 1);
  const second = await listEvents(env, "owner", first.nextCursor, 10, 1);
  const third = await listEvents(env, "owner", second.nextCursor, 1, 1000);
  assert.deepEqual([...first.events, ...second.events, ...third.events], batch.map((p) => p.event));
  assert.deepEqual(counts, [2, 1, 1]);
});
