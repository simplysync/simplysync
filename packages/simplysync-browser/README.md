# @simplysync/browser

Browser platform adapters for SimplySync: a synchronous sql.js driver backed by
IndexedDB snapshots, encrypted recovery-key storage using a non-extractable Web
Crypto key, persistent-storage requests, and an enforced single-writer lock.

## Use from source

Use the `web` selective clone preset. It includes this workspace, the browser
TodoList, React bindings, engine, and protocol; run
`bun install --no-save && bun run build` in the resulting clone.

## Quick start

```ts
import {
  createEncryptedSecureStorage,
  createIndexedDbSnapshotStore,
  createSqlJsDriverFactory,
  createBrowserOwnerStore,
  deriveBrowserAppOwner,
} from "@simplysync/browser";

const secureStorage = createEncryptedSecureStorage({
  databaseName: "simplysync-todos",
});
const snapshots = createIndexedDbSnapshotStore({
  databaseName: "simplysync-todos",
});
const createSqliteDriver = createSqlJsDriverFactory({
  store: snapshots,
  locateFile: () => "/sql-wasm.wasm",
});
const ownerStore = createBrowserOwnerStore(secureStorage);
const owner = await deriveBrowserAppOwner(
  await ownerStore.loadOrCreateRecoveryKey(),
);
```

New browser owners get a 12-word BIP39 recovery phrase. Restore accepts either
a BIP39 phrase or an `sf1_` key, and invalid stored credentials are never
silently replaced with a different owner. Owner changes and first-time creation
queue across tabs through Web Locks. Without Web Locks the owner store can
coordinate only callers in the same JavaScript context.

The driver runs sql.js in memory and writes whole-database snapshots to
IndexedDB. The default store saves chunks of up to 4 MiB in one transaction with
a manifest. A quota error or interruption before commit leaves the last saved
snapshot readable. Snapshots are encrypted by default with AES-256-GCM under the
same non-extractable master key as secure storage. Older encrypted and plaintext
snapshots load and are converted on the next save. Once the new format commits,
an older client cannot open it. Test your app's export and restore path before
using it for a rollback. Pass
`createIndexedDbSnapshotStore({ encrypt: false })` to keep plaintext. A custom
key-value store supplied through `store` retains the legacy single-value layout.

A successful SQLite write updates memory immediately. Shared tabs start saving
local mutations immediately. Other writes use a 250 ms debounce and a 2 s
maximum scheduling delay by default. Surface
`onPersistenceStateChange` to show **saving** until IndexedDB commits, **saved**
after commit, and **failed** if a save rejects. Call `persistNow(name)` to wait for
current writes or retry a failure. The open database keeps its current edits
after failure. The web demo offers an encrypted backup using the engine's
`exportDatabase()`. A hidden-page flush is best-effort.

On desktop Chrome 158, 32,768 notes with 4 KiB bodies produced a 144 MiB
SQLite image. Chunking changes how IndexedDB stores the image. Each save still
copies the full SQLite database. The initial save took about 362 ms, and five title edits took a
median of about 249 ms to persist, excluding debounce. The image reopened
offline after abrupt browser termination. Measure whole-image latency and
memory use on your target browsers and devices before sizing your workload.

## Multiple tabs

Browser engines use `writerLock: "shared"` by default. Open the same app in
two tabs to edit offline in both. Use the same database name, schema, storage,
owner and relay settings in every tab. Pass `writerLock: "required"` to
`createSqlJsDriverFactory` to restrict access to one tab. Raw sql.js drivers
and older engines without event forwarding keep exclusive access.

One tab holds the writer lock, persists snapshots and talks to the relay. Each
peer reads a local copy and forwards committed events through BroadcastChannel.
The writer merges them with the same last-write-wins rules as relay events.
`persistNow()` waits for the writer to acknowledge the IndexedDB commit. If the
writer closes, the next tab loads the last committed image and replays pending
edits. Close other tabs before replacing the owner or importing a backup.
Browsers without BroadcastChannel fall back to the exclusive lock. An older
exclusive build must close before a shared session can open.

`locateFile` must resolve sql.js' `sql-wasm.wasm` in your bundler or public
assets. Await `closeSqlJsDatabases()` before intentional shutdown. If the save
fails, the close rejects and retains the database and writer lock for retry.


## Chromium acceptance check

With Bun and a local Chromium or Chrome installation, run from the repository
root.

```sh
CHROMIUM_BIN=/path/to/chromium bun run --cwd packages/simplysync-browser test:chromium
```

Omit `CHROMIUM_BIN` if `chromium`, `chromium-browser`, or `google-chrome` is on your
PATH. The check uses a temporary profile and runs outside the default test
suite. It verifies plaintext and AES-GCM legacy snapshot migration, saves 32,768
notes with 4 KiB bodies, kills Chromium during an IndexedDB write, and checks
that all notes reopen offline with the last committed title.
