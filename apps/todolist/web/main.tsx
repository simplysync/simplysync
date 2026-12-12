// The canonical SimplySync todo demo in a browser.
//
// Two engines ("Alice" and "Bob") share one owner and can sync through the
// source-owned Cloudflare relay. The schema is the same `todo(id, title, done)`
// contract used by the CLI, Swift, Kotlin, and React Native clients.
// Local SQLite (sql.js) remains the source of truth, writes are encrypted before
// they leave the device, and conflicts resolve last-write-wins by HLC.

import { StrictMode, useEffect, useId, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  createSync,
  type AppOwner,
  type Query,
  type SyncEngine,
  type SyncState,
} from "@simplysync/engine";
import { SyncProvider, useQuery, useSync, useSyncState } from "@simplysync/react";
import {
  closeSqlJsDatabases,
  createBrowserOwnerStore,
  createEncryptedSecureStorage,
  createIndexedDbSnapshotStore,
  createSqlJsDriverFactory,
  deriveBrowserAppOwner,
  getActiveDb,
  persistNow,
  type BrowserOwnerStore,
  type BrowserPersistenceState,
  type IndexedDbSnapshotStore,
} from "@simplysync/browser";
import { DB_NAME, schema, type TodoSchema } from "./schema";
import { createDemoFetch, demoRelayUrl } from "./demo-relay";
import { RELAY_KEY, httpTransport, loadRelayUrl, saveRelayUrl } from "./relay";
import { readOutboxDiagnostics } from "./internals";
import { bootRefusal, keepTodosUnderSuppliedOwner } from "./recovery";
import { createTodoListQuery, type TodoRow } from "./todo-query";

type Engine = SyncEngine<TodoSchema>;
const RECOVERY_CONFIRMED_KEY = `${DB_NAME}:recoveryConfirmed`;

const hasDemoRelay = document.getElementById("app")?.hasAttribute("data-disposable-relay") === true;

const DEVICES = [
  { name: `${DB_NAME}-alice`, label: "Alice" },
  { name: `${DB_NAME}-bob`, label: "Bob" },
] as const;

// Both device engines must start together so their writer lives in the
// same tab as the disposable relay. Serialize startup and app-owned changes
// to the single external recovery key across both databases.
const demoLock = DB_NAME + ":setup";
const selectedRelay = () => loadRelayUrl() || (hasDemoRelay ? demoRelayUrl : "");

async function changeOwner(action: () => Promise<void>) {
  await navigator.locks.request(demoLock, async () => {
    const { held = [] } = await navigator.locks.query();
    for (const { name } of DEVICES) {
      const users = held.filter(lock => lock.name === `simplysync:${name}`);
      if (users.length > (getActiveDb(name) ? 1 : 0)) {
        throw new Error("Close the other demo tabs before changing the recovery key.");
      }
    }
    await action();
  });
}

async function reloadApp(): Promise<void> {
  await persistNow();
  location.reload();
}

type Notify = (text: string | null) => void;

async function copyRecoveryKey(owner: AppOwner, setMessage: Notify, setError: Notify) {
  try {
    await navigator.clipboard.writeText(owner.recoveryKey);
    setMessage("Recovery key copied.");
    setError(null);
  } catch (caught) {
    setError(caught instanceof Error ? caught.message : String(caught));
  }
}

async function restoreOwner(
  ownerStore: BrowserOwnerStore,
  snapshots: IndexedDbSnapshotStore,
  credential: string,
  setError: Notify,
) {
  try {
    await changeOwner(async () => {
      await persistNow();
      await ownerStore.setRecoveryKey(credential);
      await closeSqlJsDatabases();
      await snapshots.clear();
      location.reload();
    });
  } catch (caught) {
    setError(caught instanceof Error ? caught.message : String(caught));
  }
}

function rawSelect(dbName: string, sql: string): Record<string, unknown>[] {
  const db = getActiveDb(dbName);
  if (!db) return [];
  try {
    const stmt = db.prepare(sql);
    try {
      const rows: Record<string, unknown>[] = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  } catch {
    return [];
  }
}

function SyncBadge({ state, relayReady }: { state: SyncState; relayReady: boolean }) {
  if (!relayReady) {
    return <span className="pg-badge pg-badge-idle">Local only</span>;
  }
  const map: Record<SyncState["type"], { text: string; cls: string }> = {
    SyncStateInitial: { text: "Manual sync", cls: "pg-badge-idle" },
    SyncStateIsSyncing: { text: "Syncing…", cls: "pg-badge-sync" },
    SyncStateIsSynced: { text: "Manual sync", cls: "pg-badge-idle" },
    SyncStateIsNotSynced: { text: "Needs attention", cls: "pg-badge-err" },
  };
  const info = map[state.type];
  return (
    <span
      className={`pg-badge ${info.cls}`}
      title={state.type === "SyncStateIsNotSynced" ? state.error : undefined}
    >
      {info.text}
    </span>
  );
}

function AddTodoForm({ engine, deviceLabel }: { engine: Engine; deviceLabel: string }) {
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) {
      setError("Enter a todo.");
      return;
    }
    const result = engine.insert("todo", { title: trimmed, done: 0 });
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    setTitle("");
    setError(null);
  }

  return (
    <form className="pg-form" onSubmit={handleSubmit}>
      <input
        aria-label={`Todo title for ${deviceLabel}`}
        aria-describedby={error ? errorId : undefined}
        aria-invalid={Boolean(error)}
        placeholder="What needs doing?"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
      />
      <button type="submit" aria-label={`Add todo to ${deviceLabel}`}>Add</button>
      <p id={errorId} className="pg-error pg-form-error" role={error ? "alert" : undefined}>
        {error}
      </p>
    </form>
  );
}

function TodoItem({ engine, row }: { engine: Engine; row: TodoRow }) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(row.title);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) setTitle(row.title);
  }, [editing, row.title]);

  function toggle() {
    const result = engine.update("todo", {
      id: row.id,
      done: row.done ? 0 : 1,
    });
    if (!result.ok) setError(result.error.message);
  }

  function save() {
    const trimmed = title.trim();
    if (!trimmed) {
      setError("A todo needs a title.");
      return;
    }
    const result = engine.update("todo", { id: row.id, title: trimmed });
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    setEditing(false);
    setError(null);
  }

  function remove() {
    const result = engine.delete("todo", row.id);
    if (!result.ok) setError(result.error.message);
  }

  if (editing) {
    return (
      <li className="pg-list-edit">
        <input
          aria-label={`Edit ${row.title}`}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") save();
            if (event.key === "Escape") setEditing(false);
          }}
          autoFocus
        />
        <button onClick={save}>Save</button>
        <button className="pg-ghost" onClick={() => setEditing(false)}>
          Cancel
        </button>
        {error ? <p className="pg-error" role="alert">{error}</p> : null}
      </li>
    );
  }

  return (
    <li className="pg-todo">
      <label className="pg-todo-label">
        <input
          className="pg-check"
          type="checkbox"
          aria-label={`Mark ${row.title} ${row.done ? "incomplete" : "complete"}`}
          checked={row.done !== 0}
          onChange={toggle}
        />
        <span className={row.done ? "pg-todo-title pg-todo-done" : "pg-todo-title"}>
          {row.title}
        </span>
      </label>
      <button className="pg-ghost" aria-label={`Edit ${row.title}`} onClick={() => setEditing(true)}>
        Edit
      </button>
      <button className="pg-del" aria-label={`Delete ${row.title}`} onClick={remove}>
        ×
      </button>
      {error ? <p className="pg-error" role="alert">{error}</p> : null}
    </li>
  );
}

function Internals({ name }: { name: string }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((value) => value + 1), 750);
    return () => clearInterval(timer);
  }, []);

  const meta = Object.fromEntries(
    rawSelect(name, `select key, value from "_sync_meta"`).map((row) => [
      row.key as string,
      row.value as string,
    ]),
  );
  const outbox = readOutboxDiagnostics((sql) => rawSelect(name, sql));
  const seen =
    (rawSelect(name, `select count(*) as c from "_sync_seen"`)[0]?.c as number) ?? 0;
  const cursors = Object.entries(meta).filter(([key]) => key.startsWith("cursor:"));
  const latest = outbox.recent[0]?.envelope_json as string | undefined;

  let cipher = "Ciphertext appears after the first write.";
  if (latest) {
    try {
      cipher = JSON.stringify(JSON.parse(latest), null, 2);
    } catch {
      cipher = latest;
    }
  }

  return (
    <details className="pg-internals">
      <summary>Inspect sync state</summary>
      <dl className="pg-stats">
        <div><dt>HLC time</dt><dd>{meta["hlc:time"] ?? "—"}</dd></div>
        <div><dt>HLC counter</dt><dd>{meta["hlc:counter"] ?? "—"}</dd></div>
        <div><dt>outbox pending</dt><dd>{outbox.pending}</dd></div>
        <div><dt>outbox total</dt><dd>{outbox.total}</dd></div>
        <div><dt>seen events</dt><dd>{seen}</dd></div>
        <div><dt>cursor</dt><dd>{cursors.map(([, value]) => value).join(", ") || "—"}</dd></div>
      </dl>
      <p className="pg-label">Recent events (latest 8; what the relay receives)</p>
      <table className="pg-events">
        <thead>
          <tr><th>eventId (HLC)</th><th>device</th><th>pushed</th></tr>
        </thead>
        <tbody>
          {outbox.recent.map((row) => {
            let device = "";
            try {
              device = (JSON.parse(row.envelope_json as string).deviceId as string) ?? "";
            } catch {
              device = "";
            }
            return (
              <tr key={row.event_id as string}>
                <td className="pg-mono">{(row.event_id as string).slice(0, 18)}…</td>
                <td className="pg-mono">{device}</td>
                <td>{row.pushed_at ? "✓" : "·"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="pg-label">Latest envelope — opaque to the relay</p>
      <pre className="pg-cipher">{cipher}</pre>
    </details>
  );
}

function DeviceBody({
  name,
  label,
  todosQuery,
  relayUrl,
}: {
  name: string;
  label: string;
  todosQuery: Query<TodoRow>;
  relayUrl: string;
}) {
  const engine = useSync<TodoSchema>();
  const todos = useQuery(todosQuery);
  const syncState = useSyncState();
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const completed = todos.filter((todo) => todo.done !== 0).length;
  const relayReady = Boolean(relayUrl.trim());

  async function syncOnce() {
    if (!relayReady) {
      setSyncMessage("Connect a relay before syncing. Local edits still work.");
      return;
    }
    setSyncMessage(`Syncing ${label}…`);
    try {
      await engine.sync();
      const state = engine.getSyncState();
      if (state.type !== "SyncStateIsNotSynced") {
        setSyncMessage(`${label} finished syncing.`);
      } else if (state.kind === "readOnly") {
        setSyncMessage("Relay is read-only. Local edits stay queued.");
      } else if (state.kind === "rateLimited" && state.retryAt) {
        setSyncMessage(`Relay allowance resets ${new Date(state.retryAt).toLocaleString()}.`);
      } else {
        setSyncMessage(`${label} could not finish syncing: ${state.error ?? state.kind ?? "relay unavailable"}`);
      }
    } catch (caught) {
      setSyncMessage(
        `${label} could not sync: ${caught instanceof Error ? caught.message : String(caught)}`,
      );
    }
  }

  const titleId = `device-${label.toLowerCase()}-title`;

  return (
    <>
      <header className="pg-card-head">
        <div className="pg-device-title">
          <h2 id={titleId}>{label}</h2>
          <span className="pg-sub">Device · local SQLite</span>
          <SyncBadge state={syncState} relayReady={relayReady} />
        </div>
        <div className="pg-head-right">
          <span className="pg-count">{completed} of {todos.length} complete</span>
          <button
            className="pg-ghost"
            disabled={!relayReady || syncState.type === "SyncStateIsSyncing"}
            onClick={() => void syncOnce()}
          >
            Sync {label}
          </button>
        </div>
      </header>
      <AddTodoForm engine={engine} deviceLabel={label} />
      {todos.length === 0 ? (
        <p className="pg-empty">
          {label === "Bob"
            ? "Bob starts empty. Sync Alice, then Bob, to bring changes here."
            : "No todos yet. Add one here or load the example."}
        </p>
      ) : (
        <ul className="pg-list">
          {todos.map((todo) => (
            <TodoItem key={todo.id} engine={engine} row={todo} />
          ))}
        </ul>
      )}
      {syncMessage ? <p className="pg-sync-message" role="status">{syncMessage}</p> : null}
      <Internals name={name} />
    </>
  );
}

function TopBar({
  engines,
  owner,
  relayUrl,
  onRelayChange,
  ownerStore,
  snapshots,
}: {
  engines: readonly Engine[];
  owner: AppOwner;
  relayUrl: string;
  onRelayChange: (url: string) => void;
  ownerStore: BrowserOwnerStore;
  snapshots: IndexedDbSnapshotStore;
}) {
  const [relayDraft, setRelayDraft] = useState(relayUrl === demoRelayUrl ? "" : relayUrl);
  const [credential, setCredential] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRelayDraft(relayUrl === demoRelayUrl ? "" : relayUrl);
  }, [relayUrl]);

  function applyRelay() {
    const trimmed = relayDraft.trim();
    if (trimmed) {
      try {
        const url = new URL(trimmed);
        if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
      } catch {
        setError("Enter a complete http:// or https:// relay URL.");
        setMessage(null);
        return;
      }
    }
    saveRelayUrl(trimmed);
    onRelayChange(trimmed || (hasDemoRelay ? demoRelayUrl : ""));
    setMessage(
      trimmed
        ? "Relay ready. This demo syncs only when you use a device's Sync button."
        : hasDemoRelay ? "Using the disposable demo relay." : "Local-only mode.",
    );
    setError(null);
  }

  function seed() {
    const existing = rawSelect(
      DEVICES[0].name,
      `select count(*) as count from "todo" where "isDeleted" = 0`,
    );
    if (Number(existing[0]?.count ?? 0) > 0) {
      setMessage("Alice already has todos. The example was not added again.");
      setError(null);
      return;
    }
    const result = engines[0]?.batch(
      ["Buy milk", "Walk the dog", "Write the report"].map((title) => ({
        table: "todo" as const,
        values: { title, done: 0 },
      })),
    );
    if (!result) {
      setError("Alice's local database is still starting. Try again in a moment.");
      return;
    }
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    setMessage("Three todos added on Alice. Sync to send them to Bob.");
    setError(null);
  }

  async function reset() {
    if (!confirm("Reset to a brand-new owner? This wipes both local devices.")) return;
    try {
      await changeOwner(async () => {
        await closeSqlJsDatabases();
        await snapshots.clear();
        await ownerStore.rotateRecoveryKey();
        location.reload();
      });
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <section className="pg-topbar" aria-label="Demo setup">
      <div className="pg-runbook">
        <div className="pg-runbook-head">
          <div>
            <h2>Try the sync loop</h2>
            <p>This demo pauses background sync so each hop stays visible.</p>
          </div>
          <button className="pg-ghost" onClick={seed}>Load example on Alice</button>
        </div>
        <ol className="pg-steps">
          <li><span><strong>Change Alice.</strong> Add, edit, or complete a todo.</span></li>
          <li><span><strong>Sync Alice.</strong> Encrypted changes go to the relay.</span></li>
          <li><span><strong>Sync Bob.</strong> Bob pulls them into its own SQLite.</span></li>
        </ol>
      </div>

      <div className="pg-controls">
        <label className="pg-field">
          <span>Relay URL</span>
          <span className="pg-inline">
            <input
              aria-label="Relay URL"
              placeholder="https://your-relay.workers.dev"
              value={relayDraft}
              onChange={(event) => setRelayDraft(event.target.value)}
            />
            <button onClick={applyRelay}>Use relay</button>
          </span>
        </label>
        <p className="pg-hint">
          {hasDemoRelay && relayUrl === demoRelayUrl
            ? "The demo relay keeps encrypted changes in memory. Open another tab to edit the same devices. "
            : ""}
          For sync across real devices, <a href="https://cloud.simplysync.org/">use SimplySync Cloud</a>
          {" or "}<a href="https://simplysync.org/self-hosting">host your own relay</a>.
        </p>
        {message ? <p className="pg-hint" role="status">{message}</p> : null}
        {error ? <p className="pg-error" role="alert">{error}</p> : null}
      </div>

      <details className="pg-owner-settings">
        <summary>Owner &amp; recovery</summary>
        <div className="pg-owner-settings-body">
          <div>
            <p className="pg-owner-id"><strong>Owner ID</strong> <code>{owner.id}</code></p>
            <h3>Add another device</h3>
            <p className="pg-hint">Restore this recovery key on the other device.</p>
            <p className="pg-mnemonic">{owner.recoveryKey}</p>
            <p className="pg-warning">If you lose this key, no one can recover your synced data.</p>
            <button
              className="pg-ghost"
              onClick={() => void copyRecoveryKey(owner, setMessage, setError)}
            >
              Copy recovery key
            </button>
          </div>
          <div>
            <h3>Restore another owner</h3>
            <p className="pg-hint">This replaces both local demo devices.</p>
            <textarea
              aria-label="Recovery key or phrase"
              placeholder="paste your recovery phrase"
              value={credential}
              onChange={(event) => setCredential(event.target.value)}
              rows={3}
            />
            <button
              disabled={!credential.trim()}
              onClick={() => void restoreOwner(ownerStore, snapshots, credential, setError)}
            >
              Restore owner
            </button>
            <button className="pg-danger" onClick={() => void reset()}>
              Reset owner
            </button>
          </div>
        </div>
      </details>
    </section>
  );
}

function RecoverySetup({
  owner,
  ownerStore,
  snapshots,
  onComplete,
}: {
  owner: AppOwner;
  ownerStore: BrowserOwnerStore;
  snapshots: IndexedDbSnapshotStore;
  onComplete: () => void;
}) {
  const [credential, setCredential] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  return (
    <main className="pg-onboarding">
      <p className="pg-onboarding-kicker">Before you start</p>
      <h1>Keep your recovery key</h1>
      <p className="pg-onboarding-copy">
        Save it if you want to restore this owner elsewhere or add another
        device. You can continue without copying it for this disposable demo.
      </p>
      <p className="pg-mnemonic">{owner.recoveryKey}</p>
      <p className="pg-warning">
        If you lose this key, no one can recover your synced data.
      </p>
      <div className="pg-actions">
        <button
          className="pg-ghost"
          onClick={() => void copyRecoveryKey(owner, setMessage, setError)}
        >
          Copy recovery key
        </button>
        <button
          onClick={() => {
            localStorage.setItem(RECOVERY_CONFIRMED_KEY, owner.id);
            onComplete();
          }}
        >
          Continue to demo
        </button>
      </div>
      {message ? <p className="pg-hint" role="status">{message}</p> : null}

      <details className="pg-restore pg-onboarding-restore">
        <summary>Already have a recovery key?</summary>
        <textarea
          aria-label="Existing recovery key or phrase"
          placeholder="paste your recovery phrase"
          value={credential}
          onChange={(event) => setCredential(event.target.value)}
          rows={3}
        />
        <button
          disabled={!credential.trim()}
          onClick={() => void restoreOwner(ownerStore, snapshots, credential, setError)}
        >
          Restore this owner
        </button>
      </details>
      {error ? <p className="pg-error" role="alert">{error}</p> : null}
    </main>
  );
}

// Shown instead of the demo when the saved recovery key can't be used: it is
// unreadable, or it names a different owner than a device's todos. Nothing is
// deleted here; both ways out keep the local todos.
function CredentialRecovery({
  message,
  ownerStore,
  keepTodos,
}: {
  message: string;
  ownerStore: BrowserOwnerStore;
  keepTodos: () => Promise<void>;
}) {
  const [credential, setCredential] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await changeOwner(action);
      await reloadApp();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setBusy(false);
    }
  }

  return (
    <main className="pg-onboarding">
      <p className="pg-onboarding-kicker">Recovery key needed</p>
      <h1>This browser can't use its saved recovery key</h1>
      <p className="pg-onboarding-copy">{message}</p>
      <textarea
        aria-label="Recovery key or phrase for these todos"
        placeholder="paste your recovery phrase"
        value={credential}
        onChange={(event) => setCredential(event.target.value)}
        rows={3}
      />
      <div className="pg-actions">
        <button
          disabled={busy || !credential.trim()}
          onClick={() =>
            void run(async () => {
              await ownerStore.setRecoveryKey(credential.trim());
            })
          }
        >
          Use this recovery key
        </button>
        <button
          className="pg-ghost"
          disabled={busy}
          onClick={() => {
            if (
              confirm(
                "Start a new recovery key and keep these todos? Other devices on the old key won't see changes made here.",
              )
            ) {
              void run(keepTodos);
            }
          }}
        >
          Start a new key and keep these todos
        </button>
      </div>
      {error ? <p className="pg-error" role="alert">{error}</p> : null}
    </main>
  );
}

function createPersistenceStore() {
  let states: ReadonlyMap<string, BrowserPersistenceState> = new Map();
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => states,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(state: BrowserPersistenceState) {
      states = new Map(states).set(state.name, state);
      for (const listener of listeners) listener();
    },
  };
}

function LocalSave({
  engine,
  label,
  name,
  state,
}: {
  engine: Engine;
  label: string;
  name: string;
  state?: BrowserPersistenceState;
}) {
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  if (!state) return null;

  async function exportBackup() {
    setExporting(true);
    setExportError(null);
    try {
      const envelope = await engine.exportDatabase();
      const url = URL.createObjectURL(new Blob([JSON.stringify(envelope)], { type: "application/json" }));
      const download = document.createElement("a");
      download.href = url;
      download.download = `simplysync-${label.toLowerCase()}-backup.json`;
      download.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error));
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="pg-local-save">
      <p role="status">
        {state.status === "saving" && `${label}: Saving on this browser…`}
        {state.status === "saved" && `${label}: Saved on this browser`}
        {state.status === "failed" && `${label}: Local save failed. Keep this tab open to retry or download an encrypted backup.`}
      </p>
      {state.status === "failed" && (
        <div className="pg-local-save-actions">
          <button className="pg-ghost" type="button" onClick={() => void persistNow(name).catch(() => undefined)}>
            Retry local save
          </button>
          <button className="pg-ghost" type="button" disabled={exporting} onClick={() => void exportBackup()}>
            {exporting ? "Preparing encrypted backup…" : "Download encrypted backup"}
          </button>
        </div>
      )}
      {exportError && <p role="alert">Backup failed. {exportError}</p>}
    </div>
  );
}

function App({
  engines,
  owner,
  todosQuery,
  initialRelayUrl,
  ownerStore,
  snapshots,
  persistence,
}: {
  engines: readonly Engine[];
  owner: AppOwner;
  todosQuery: Query<TodoRow>;
  initialRelayUrl: string;
  ownerStore: BrowserOwnerStore;
  snapshots: IndexedDbSnapshotStore;
  persistence: ReturnType<typeof createPersistenceStore>;
}) {
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(
    () => (hasDemoRelay && initialRelayUrl === demoRelayUrl) || localStorage.getItem(RECOVERY_CONFIRMED_KEY) === owner.id,
  );
  const [relayUrl, setRelayUrl] = useState(initialRelayUrl);
  const persistenceStates = useSyncExternalStore(persistence.subscribe, persistence.getSnapshot);

  // Sync is explicit, but the request can come from any tab. The writer
  // must have the same relay selected as the tab with the Sync button.
  function selectRelay(url: string) {
    for (const engine of engines) engine.setTransports(httpTransport(url));
    setRelayUrl(url);
  }
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === RELAY_KEY) selectRelay(selectedRelay());
      if (event.key === RECOVERY_CONFIRMED_KEY && event.newValue === owner.id) {
        setRecoveryConfirmed(true);
      }
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [engines, owner.id]);

  if (!recoveryConfirmed) {
    return (
      <RecoverySetup
        onComplete={() => setRecoveryConfirmed(true)}
        owner={owner}
        ownerStore={ownerStore}
        snapshots={snapshots}
      />
    );
  }

  return (
    <>
      <header className="pg-header">
        <h1>Watch two local databases converge</h1>
        <p>
          Alice and Bob are separate SQLite databases in this browser. Change one,
          sync each device, and compare. The relay receives ciphertext—not todo text.
        </p>
      </header>
      <TopBar
        engines={engines}
        owner={owner}
        relayUrl={relayUrl}
        onRelayChange={selectRelay}
        ownerStore={ownerStore}
        snapshots={snapshots}
      />
      <main className="pg-grid" aria-label="Synced todo devices">
        {DEVICES.map((device, index) => (
          <section
            key={device.name}
            className="pg-card pg-device"
            aria-labelledby={`device-${device.label.toLowerCase()}-title`}
          >
            <SyncProvider value={engines[index]}>
              <DeviceBody
                name={device.name}
                label={device.label}
                todosQuery={todosQuery}
                relayUrl={relayUrl}
              />
            </SyncProvider>
            <LocalSave
              engine={engines[index]}
              label={device.label}
              name={device.name}
              state={persistenceStates.get(device.name)}
            />
          </section>
        ))}
      </main>
    </>
  );
}

// Only an older build or a browser without BroadcastChannel needs this.
async function waitForExclusiveTab(root: HTMLElement): Promise<boolean> {
  const locks = navigator.locks;
  if (!locks?.query) return false;
  const names = DEVICES.map((device) => `simplysync:${device.name}`);
  const { held = [] } = await locks.query();
  if (!held.some(lock => lock.mode === "exclusive" && lock.name && names.includes(lock.name))) return false;

  createRoot(root).render(
    <StrictMode>
      <main className="pg-onboarding">
        <p className="pg-onboarding-kicker">Already open</p>
        <h1>Waiting for the other demo tab</h1>
        <p className="pg-onboarding-copy">
          Close the tab that has exclusive access to these todos. This tab will reload automatically.
        </p>
      </main>
    </StrictMode>,
  );
  await Promise.all(names.map((name) => locks.request(name, { mode: "shared" }, async () => undefined)));
  location.reload();
  return true;
}

async function bootstrap(): Promise<void> {
  const secureStorage = createEncryptedSecureStorage({
    databaseName: DB_NAME,
  });
  const ownerStore = createBrowserOwnerStore(secureStorage, {
    key: `${DB_NAME}:recoveryKey`,
  });
  // The owner store refuses an unreadable saved key rather than replacing it.
  let owner: AppOwner | null = null;
  try {
    owner = await deriveBrowserAppOwner(await ownerStore.loadOrCreateRecoveryKey());
  } catch {
    owner = null;
  }
  const relayUrl = selectedRelay();
  const relayFetch = hasDemoRelay ? createDemoFetch(fetch) : fetch;
  const snapshots = createIndexedDbSnapshotStore({
    databaseName: DB_NAME,
  });
  const persistence = createPersistenceStore();
  const createSqliteDriver = createSqlJsDriverFactory({
    store: snapshots,
    locateFile: () => "sql-wasm.wasm",
    onPersistenceStateChange: persistence.update,
  });

  const make = (name: string, supplied: AppOwner): Engine =>
    createSync({ createSqliteDriver, secureStorage, reloadApp, fetch: relayFetch })(
      schema,
      {
        name,
        externalAppOwner: supplied,
        transports: httpTransport(relayUrl),
        autoSync: false,
      },
    );
  const makeAll = (supplied: AppOwner): Engine[] =>
    DEVICES.map((device) => make(device.name, supplied));

  const root = document.getElementById("app");
  if (!root) return;

  // The engine refuses a key that names a different owner than a device's
  // todos (docs/local-first/guide.md, "When boot refuses the recovery key").
  const engines = owner ? makeAll(owner) : [];
  const refusal = owner ? await bootRefusal(engines) : null;
  if (!owner || refusal) {
    createRoot(root).render(
      <StrictMode>
        <CredentialRecovery
          message={
            refusal?.message ??
            "The saved recovery key can't be read. Nothing was changed."
          }
          ownerStore={ownerStore}
          keepTodos={async () => {
            if (owner) return keepTodosUnderSuppliedOwner(engines);
            // Unreadable: mint a key, then move each device's todos to it.
            await ownerStore.rotateRecoveryKey();
            const minted = await deriveBrowserAppOwner(
              await ownerStore.loadOrCreateRecoveryKey(),
            );
            await keepTodosUnderSuppliedOwner(makeAll(minted));
          }}
        />
      </StrictMode>,
    );
    return;
  }
  const todos = createTodoListQuery(engines[0]);
  createRoot(root).render(
    <StrictMode>
      <App
        engines={engines}
        owner={owner}
        todosQuery={todos}
        initialRelayUrl={relayUrl}
        ownerStore={ownerStore}
        snapshots={snapshots}
        persistence={persistence}
      />
    </StrictMode>,
  );
}

async function start() {
  const root = document.getElementById("app");
  if (!root) return;
  try {
    if (!navigator.locks) throw new Error("Open the demo in a browser with Web Locks support.");
    if (await waitForExclusiveTab(root)) return;
    await navigator.locks.request(demoLock, bootstrap);
  } catch (error) {
    createRoot(root).render(
      <main className="pg-onboarding">
        <h1>Couldn’t open the demo</h1>
        <p role="alert">{error instanceof Error ? error.message : "Try reloading the page."}</p>
        <button onClick={() => location.reload()}>Reload</button>
      </main>,
    );
  }
}

window.addEventListener("pagehide", event => {
  if (event.persisted) void closeSqlJsDatabases().catch(console.error);
});
window.addEventListener("pageshow", event => {
  if (event.persisted) location.reload();
});
void start();
