// Generates the cross-language conformance corpus every port asserts against.
// The ports cannot read this package's path — their CI clones are cone-mode
// sparse checkouts that do not contain it — so this script writes all three
// copies itself. Hand-copying was the previous arrangement and it could go
// stale silently: a port kept proving conformance to an older corpus while
// passing. `bun run vectors:check` fails if the copies ever diverge.
//
// The corpus locks two fixed recovery credentials (an `sf1_` key and a BIP39
// mnemonic) to their derived identity + a byte-exact sealed envelope, using a
// FIXED nonce (via `unsafeSealPayloadWithNonce`) so every platform can assert exact
// ciphertext, not just "it round-trips". Regenerate only deliberately — a
// diff here means the protocol's wire format changed.
//
// `hlcOrder` pins the last-write-wins tiebreak itself. Ordering drifted once
// already (TS used `localeCompare` while the ports used code-unit `<`), which
// silently hands two devices different winners for the same pair of events;
// the cases below are the ones where locale collation disagrees with code
// units, so a port that reaches for a locale-aware comparator fails here.
//
// Run: bun run scripts/gen-vectors.ts

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../src/crypto.ts";
import {
  base64UrlDecode,
  base64UrlEncode,
  compareHlc,
  createHlc,
  deriveIdentity,
  getHlcAdmissibility,
  TEST_MNEMONIC,
  TEST_RECOVERY_KEY,
  unsafeSealPayloadWithNonce,
  type SyncPayload,
} from "../src/index.ts";

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Fixed generator inputs. Must stay byte-identical across regenerations, and
// must match apps/todolist/swift/verify/main.swift.
const EVENT_ID = "00000abcde-0000-dev1";
const DEVICE_ID = "dev1";
const CREATED_AT = "2026-01-01T00:00:00.000Z";
const NONCE_B64 = "BRIfLDlGU2BteoeU";

// The title deliberately exercises the canonicalization edge cases the corpus
// was previously blind to: an escaped quote and backslash, control chars
// (newline/tab), a surrogate-pair emoji, and CJK. All four ports must escape
// and UTF-8-encode these identically or a client's note fails to decrypt on
// another platform. Keep this string byte-identical to the ports'
// ConformanceTest / verify payloads.
const PAYLOAD: SyncPayload<{ done: number; title: string }> = {
  schemaVersion: 1,
  table: "todo",
  op: "upsert",
  rowId: "row-123",
  hlc: EVENT_ID,
  value: { done: 0, title: 'Hello "q" \\ 🌍 中文\n\t end' },
};

// deriveIdentity auto-detects the credential form, so one deriver covers both.
const FIXED_INPUTS: Record<string, string> = {
  sf1: TEST_RECOVERY_KEY,
  mnemonic: TEST_MNEMONIC,
};

const REPO_ROOT = dirname(dirname(PACKAGE_ROOT));

// Every consumer of the corpus, written from this one generation. Ports read
// their own copy because their CI clones cannot see this package.
const CORPUS_PATHS = [
  join(PACKAGE_ROOT, "test", "vectors.json"),
  join(REPO_ROOT, "apps", "todolist", "swift", "verify", "vectors.json"),
  join(
    REPO_ROOT,
    "apps",
    "todolist",
    "kotlin",
    "src",
    "test",
    "resources",
    "vectors.json",
  ),
];

// Pairs where locale collation and code-unit order disagree, plus the
// structural comparisons every port must agree on. `expect` is the sign
// `compareHlc(left, right)` must produce.
const HLC_ORDER_CASES = [
  {
    name: "mixed-case deviceId tiebreak",
    left: "00mpqre1qy-0000-Zzzzzzzzzzz",
    right: "00mpqre1qy-0000-aaaaaaaaaaa",
    expect: "lt",
    why: "'Z' (0x5A) precedes 'a' (0x61) by code unit; most locales sort them the other way.",
  },
  {
    name: "base64url punctuation tiebreak",
    left: "00mpqre1qy-0000-abc-defghij",
    right: "00mpqre1qy-0000-abc_defghij",
    expect: "lt",
    why: "'-' (0x2D) precedes '_' (0x5F); locale collation often ignores or reorders punctuation.",
  },
  {
    name: "millis dominates counter",
    left: "00mpqre1qy-zzzz-devA",
    right: "00mpqre1qz-0000-devA",
    expect: "lt",
    why: "Fixed-width millis compare before the counter ever matters.",
  },
  {
    name: "counter dominates deviceId",
    left: "00mpqre1qy-0001-devA",
    right: "00mpqre1qy-0002-devA",
    expect: "lt",
    why: "Counter breaks a same-millisecond tie before the deviceId does.",
  },
  {
    name: "identical stamps tie",
    left: "00mpqre1qy-0000-devA",
    right: "00mpqre1qy-0000-devA",
    expect: "eq",
    why: "An event id is its own HLC, so re-applying one must be a no-op, not a win.",
  },
] as const;

// canonicalJson is the AEAD plaintext, so every port must emit these bytes.
// Numbers stop at plain integers and short decimals on purpose: exponent forms
// (1e21, 1e-7) print differently in JS, Swift, and Kotlin, and the engines
// never need to agree on them because a receiver parses the sender's bytes
// rather than re-canonicalizing them.
const CANONICAL_JSON_CASES: ReadonlyArray<{ name: string; value: unknown }> = [
  { name: "keys sort by code unit, uppercase first", value: { b: 1, a: 2, A: 3 } },
  { name: "nested objects sort at every depth", value: { z: { y: 1, x: 2 }, a: [{ d: 1, c: 2 }] } },
  { name: "arrays keep their order", value: [3, 1, 2] },
  { name: "null, booleans and empty containers", value: { n: null, t: true, f: false, o: {}, a: [] } },
  { name: "integers and short decimals", value: [0, -1, 42, 1.5, -2.25, 9007199254740991] },
  { name: "escapes and non-ASCII", value: { s: 'q" b\\ nl\n tab\t ctl\u0001 emoji 🌍 cjk 中文 slash /' } },
];

// Fixed "now" so admissibility is a pure function of the stamp.
const HLC_NOW = Date.UTC(2026, 0, 1);
const HLC_MAKE_CASES = [
  { deviceId: "dev1", millis: 0, counter: 0 },
  { deviceId: "dev1", millis: HLC_NOW, counter: 0 },
  { deviceId: "Dev_A-9", millis: HLC_NOW, counter: 35 },
  { deviceId: "dev1", millis: HLC_NOW, counter: 1679615 },
] as const;
const HLC_ADMISSIBILITY_CASES: ReadonlyArray<{ name: string; hlc: string }> = [
  { name: "past stamp", hlc: createHlc("dev1", HLC_NOW - 86_400_000) },
  { name: "exactly at the drift bound", hlc: createHlc("dev1", HLC_NOW + 5 * 60_000) },
  { name: "one millisecond past the drift bound", hlc: createHlc("dev1", HLC_NOW + 5 * 60_000 + 1) },
  { name: "ISO timestamp is not an HLC", hlc: "2026-01-01T00:00:00.000Z" },
  { name: "uppercase millis", hlc: "00MPQRE1QY-0000-dev1" },
  { name: "short counter", hlc: "00mpqre1qy-000-dev1" },
  { name: "missing device id", hlc: "00mpqre1qy-0000-" },
  { name: "empty string", hlc: "" },
];

// ---------------------------------------------------------------------------
// Convergence: what an engine's tables must hold after it pulls these events.
//
// Unlike the sections above, the expectations here are written by hand, not
// computed from the TypeScript engine: they are the specification, and the
// TypeScript engine is checked against them exactly as the Swift and Kotlin
// ones are. Every engine pulls `envelopes` in order through its real relay
// path, as the owner of `recoveryKey`, with this schema:
//
//   todo { id, title: non-empty string, done: 0|1 }  (+ the system columns)
//
// then compares the whole `todo` table with `expect.rows` and the deferred
// queue with `expect.deferred` (`expect.deferredTypeScript` for the TypeScript
// engine, which retains a little more by design). Each case owns one row, named after the case,
// so a mismatch names the rule that broke.
// ---------------------------------------------------------------------------

const T0 = Date.UTC(2026, 0, 1);
const CREATED_AT_ROW = "2026-01-01T00:00:00.000Z";

interface ConvergenceEvent {
  readonly eventId: string;
  readonly deviceId: string;
  readonly payload: Record<string, unknown>;
}
interface ConvergenceRow {
  readonly id: string;
  readonly title: string;
  readonly done: number;
  readonly isDeleted: number;
  readonly updatedAt: string;
}
interface ConvergenceCase {
  readonly name: string;
  readonly why: string;
  readonly events: readonly ConvergenceEvent[];
  readonly rows: readonly ConvergenceRow[];
  readonly deferred: readonly string[];
  /**
   * Events only the TypeScript engine keeps in the deferred queue as well as
   * applying. A declared difference, not drift: see "Feature support by
   * engine" in docs/local-first/native.md.
   */
  readonly retainedByTypeScript: readonly string[];
}

// Event ids are unique in real life (an HLC is minted once), and engines
// dedupe on them, so each case stamps inside its own minute.
let caseBase = T0;
const stamp = (device: string, offsetMs: number, counter = 0): string =>
  createHlc(device, caseBase + offsetMs, counter);

/** A full-row upsert, shaped like the ones the engines write themselves. */
const todo = (
  rowId: string,
  hlc: string,
  fields: { title: string; done?: number; isDeleted?: number },
  extra: Record<string, unknown> = {},
): ConvergenceEvent => ({
  eventId: hlc,
  deviceId: parseDevice(hlc),
  payload: {
    schemaVersion: 1,
    table: "todo",
    op: "upsert",
    rowId,
    hlc,
    value: {
      id: rowId,
      title: fields.title,
      done: fields.done ?? 0,
      createdAt: CREATED_AT_ROW,
      updatedAt: hlc,
      isDeleted: fields.isDeleted ?? 0,
      ...extra,
    },
  },
});

const parseDevice = (hlc: string): string => hlc.split("-").slice(2).join("-");

const kept = (event: ConvergenceEvent): ConvergenceRow => {
  const value = event.payload.value as Record<string, unknown>;
  return {
    id: event.payload.rowId as string,
    title: value.title as string,
    done: value.done as number,
    isDeleted: value.isDeleted as number,
    updatedAt: event.payload.hlc as string,
  };
};

function convergenceCases(): ConvergenceCase[] {
  const cases: ConvergenceCase[] = [];
  const add = (
    name: string,
    why: string,
    events: ConvergenceEvent[],
    winner: ConvergenceEvent | null,
    deferred: ConvergenceEvent[] = [],
    retainedByTypeScript: ConvergenceEvent[] = [],
  ) => {
    caseBase += 60_000;
    cases.push({
      name,
      why,
      events,
      rows: winner ? [kept(winner)] : [],
      deferred: deferred.map((event) => event.eventId),
      retainedByTypeScript: retainedByTypeScript.map((event) => event.eventId),
    });
  };

  {
    const older = todo("newer-wins", stamp("devA", 1000), { title: "older" });
    const newer = todo("newer-wins", stamp("devB", 2000), { title: "newer", done: 1 });
    add("newer-wins", "The event with the greater HLC replaces the row.", [older, newer], newer);
  }
  {
    const older = todo("late-older-loses", stamp("devA", 1000), { title: "older" });
    const newer = todo("late-older-loses", stamp("devB", 2000), { title: "newer", done: 1 });
    add(
      "late-older-loses",
      "Arrival order is not version order: an older event that arrives last must not overwrite a newer row.",
      [newer, older],
      newer,
    );
  }
  {
    const first = todo("counter-tiebreak", stamp("devA", 1000, 1), { title: "counter 1" });
    const second = todo("counter-tiebreak", stamp("devA", 1000, 2), { title: "counter 2" });
    add("counter-tiebreak", "Within one millisecond the counter decides.", [second, first], second);
  }
  {
    const upper = todo("device-tiebreak", stamp("Zed", 1000), { title: "from Zed" });
    const lower = todo("device-tiebreak", stamp("amy", 1000), { title: "from amy" });
    add(
      "device-tiebreak",
      "A full tie falls to the device id, compared by code unit: 'a' (0x61) sorts above 'Z' (0x5A).",
      [lower, upper],
      lower,
    );
  }
  {
    const a = todo("whole-row-replace", stamp("devA", 1000), { title: "A set the title", done: 1 });
    const b = todo("whole-row-replace", stamp("devB", 2000), { title: "B never saw A", done: 0 });
    add(
      "whole-row-replace",
      "Last write wins per row, not per column: the winner's stale `done` replaces A's edit too.",
      [a, b],
      b,
    );
  }
  {
    const only = todo("redelivery", stamp("devA", 1000), { title: "delivered twice" });
    add("redelivery", "An event id is its own version, so receiving it again changes nothing.", [only, only], only);
  }
  {
    const edit = todo("tombstone-wins", stamp("devA", 1000), { title: "alive" });
    const gone = todo("tombstone-wins", stamp("devB", 2000), { title: "alive", isDeleted: 1 });
    add("tombstone-wins", "A delete is an ordinary newer row with isDeleted = 1.", [edit, gone], gone);
  }
  {
    const gone = todo("late-tombstone-loses", stamp("devA", 1000), { title: "before", isDeleted: 1 });
    const edit = todo("late-tombstone-loses", stamp("devB", 2000), { title: "edited after the delete" });
    add(
      "late-tombstone-loses",
      "A delete older than the row it meets loses like any other older event.",
      [edit, gone],
      edit,
    );
  }
  {
    const gone = todo("edit-restores", stamp("devA", 1000), { title: "deleted", isDeleted: 1 });
    const edit = todo("edit-restores", stamp("devB", 2000), { title: "restored" });
    add("edit-restores", "A newer live row replaces a tombstone: deletes are not sticky.", [gone, edit], edit);
  }
  {
    const base = todo("unknown-column", stamp("devA", 1000), { title: "has a column this build lacks" }, { priority: 3 });
    add(
      "unknown-column",
      "A column a newer app added does not block the row: every engine applies the columns it knows. TypeScript also keeps the event so an upgrade can fill the column in; Swift and Kotlin drop it.",
      [base],
      base,
      [],
      [base],
    );
  }
  {
    const hlc = stamp("devA", 1000);
    const event: ConvergenceEvent = {
      eventId: hlc,
      deviceId: "devA",
      payload: {
        schemaVersion: 1,
        table: "label",
        op: "upsert",
        rowId: "unknown-table",
        hlc,
        value: { id: "unknown-table", name: "x", createdAt: CREATED_AT_ROW, updatedAt: hlc, isDeleted: 0 },
      },
    };
    add("unknown-table", "A table this build does not declare is retained for the upgrade that adds it.", [event], null, [event]);
  }
  {
    const base = todo("future-schema-version", stamp("devA", 1000), { title: "written by a newer app" });
    const event = { ...base, payload: { ...base.payload, schemaVersion: 2 } };
    add(
      "future-schema-version",
      "A payload version above the app's own is retained unread: its fields may mean something else.",
      [event],
      null,
      [event],
    );
  }
  {
    const base = todo("future-clock", createHlc("devA", Date.UTC(2200, 0, 1)), { title: "from the year 2200" });
    add(
      "future-clock",
      "A stamp beyond the drift bound is retained until wall time catches up; applying it would let one bad clock win every conflict.",
      [base],
      null,
      [base],
    );
  }
  {
    const base = todo("unwritable-value", stamp("devA", 1000), { title: "" });
    add(
      "unwritable-value",
      "A value the column's type refuses is retained, never dropped: it is the owner's authenticated data.",
      [base],
      null,
      [base],
    );
  }
  {
    const base = todo("mismatched-stamp", stamp("devA", 1000), { title: "payload disagrees with its envelope" });
    const event = { ...base, eventId: stamp("devA", 2000) };
    add(
      "mismatched-stamp",
      "The envelope's event id is the version the relay compacts by. A payload claiming another one is discarded.",
      [event],
      null,
    );
  }
  {
    const hlc = "2026-01-01T00:00:00.000Z";
    const base = todo("malformed-stamp", hlc, { title: "stamped with a date, not an HLC" });
    add(
      "malformed-stamp",
      "A stamp that is not an HLC cannot be ordered, so the event is discarded.",
      [{ ...base, deviceId: "devA" }],
      null,
    );
  }
  return cases;
}

async function main(): Promise<void> {
  const nonce = base64UrlDecode(NONCE_B64);
  const identities: Record<string, unknown> = {};

  for (const [name, input] of Object.entries(FIXED_INPUTS)) {
    const identity = await deriveIdentity(input);

    const envelope = await unsafeSealPayloadWithNonce(
      identity,
      { eventId: EVENT_ID, deviceId: DEVICE_ID, createdAt: CREATED_AT },
      PAYLOAD,
      nonce,
    );

    // Reconstruct the exact header object unsafeSealPayloadWithNonce built internally (same
    // shape/order it feeds to canonicalJson) so we can record the literal AAD
    // string the ciphertext is bound to.
    const headerCanonical = canonicalJson({
      version: envelope.version,
      ownerId: envelope.ownerId,
      eventId: envelope.eventId,
      deviceId: envelope.deviceId,
      createdAt: envelope.createdAt,
      ...(envelope.streamId ? { streamId: envelope.streamId } : {}),
    });
    const payloadCanonical = canonicalJson(PAYLOAD);

    identities[name] = {
      input,
      ownerId: identity.ownerId,
      relayAuth: identity.relayAuth,
      streamKeyB64: identity.streamKey
        ? base64UrlEncode(identity.streamKey)
        : "",
      streamId: envelope.streamId ?? "",
      headerCanonical,
      payloadCanonical,
      nonceB64: NONCE_B64,
      ciphertextB64: envelope.ciphertext,
    };
  }

  // Generating a case the reference implementation disagrees with would ship a
  // corpus that every port must fail to match, so refuse to write one.
  for (const testCase of HLC_ORDER_CASES) {
    const actual = compareHlc(testCase.left, testCase.right);
    const sign = actual < 0 ? "lt" : actual > 0 ? "gt" : "eq";
    if (sign !== testCase.expect) {
      throw new Error(
        `hlcOrder case "${testCase.name}" expects ${testCase.expect}, ` +
          `but compareHlc returned ${sign}.`,
      );
    }
  }

  const canonicalJsonCases = CANONICAL_JSON_CASES.map((testCase) => ({
    ...testCase,
    expect: canonicalJson(testCase.value),
  }));

  const hlc = {
    nowMillis: HLC_NOW,
    make: HLC_MAKE_CASES.map((testCase) => ({
      ...testCase,
      expect: createHlc(testCase.deviceId, testCase.millis, testCase.counter),
    })),
    admissibility: HLC_ADMISSIBILITY_CASES.map((testCase) => ({
      ...testCase,
      expect: getHlcAdmissibility(testCase.hlc, HLC_NOW),
    })),
  };

  // Sealed as the sf1 test owner. Every envelope gets its own nonce: a counter
  // under a prefix no other vector uses, so the corpus stays byte-stable.
  const owner = await deriveIdentity(TEST_RECOVERY_KEY);
  const cases = convergenceCases();
  const envelopes = [];
  for (const event of cases.flatMap((testCase) => testCase.events)) {
    const convergenceNonce = new Uint8Array(12);
    convergenceNonce[0] = 0xc0;
    new DataView(convergenceNonce.buffer).setUint32(8, envelopes.length);
    envelopes.push(
      await unsafeSealPayloadWithNonce(
        owner,
        { eventId: event.eventId, deviceId: event.deviceId, createdAt: CREATED_AT_ROW },
        event.payload as unknown as SyncPayload,
        convergenceNonce,
      ),
    );
  }
  const convergence = {
    recoveryKey: TEST_RECOVERY_KEY,
    cases,
    envelopes,
    expect: {
      rows: cases.flatMap((testCase) => testCase.rows).sort((a, b) => (a.id < b.id ? -1 : 1)),
      deferred: cases.flatMap((testCase) => testCase.deferred).sort(),
      deferredTypeScript: cases
        .flatMap((testCase) => [...testCase.deferred, ...testCase.retainedByTypeScript])
        .sort(),
    },
  };

  const json = `${JSON.stringify(
    { identities, hlcOrder: HLC_ORDER_CASES, canonicalJson: canonicalJsonCases, hlc, convergence },
    null,
    2,
  )}\n`;
  for (const path of CORPUS_PATHS) {
    writeFileSync(path, json, "utf8");
    console.log(`wrote ${path}`);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
