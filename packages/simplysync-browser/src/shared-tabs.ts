import type { LocalReplica, SyncState } from "@simplysync/engine";

type Handlers = Parameters<LocalReplica["start"]>[1];
type Commit = { type: "commit"; id: string; payloads: readonly string[]; local: boolean };
type Message =
  | Commit
  | { type: "hello" | "saved" }
  | { type: "writer" | "state"; state: SyncState; from: string }
  | { type: "sync"; id: string }
  | { type: "ack"; id: string; error?: string };

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

/**
 * Keep the original lock name, in shared mode, to exclude older builds that
 * would overwrite the whole file. A second, queued lock elects exactly one
 * snapshot and relay writer. No heartbeat or timer can grant write access.
 */
export async function joinTabs(name: string, db: {
  load(): Promise<() => void>;
  flush(force?: boolean): Promise<void>;
  progress(status: "saving" | "saved"): void;
  failed(error: unknown): void;
}) {
  const key = `simplysync:${name}`;
  const entered = deferred();
  const lifetime = deferred();
  const membership = navigator.locks.request(key, { mode: "shared", ifAvailable: true }, lock => {
    if (!lock) {
      entered.reject(new Error(`Cannot open SimplySync database ${name}: another tab or window is already using it.`));
      return;
    }
    entered.resolve();
    return lifetime.promise;
  });
  void membership.catch(entered.reject);
  await entered.promise;

  const channel = new BroadcastChannel(key + ":tabs-v1");
  const waiting = new Map<string, {
    request: Commit | { type: "sync"; id: string };
    done: ReturnType<typeof deferred>;
    retry?: boolean;
  }>();
  const available = deferred();
  const connected = deferred();
  const controller = new AbortController();
  let writer = false;
  let elected = false;
  let closed = false;
  let replacing = false;
  let ready = false;
  const tabId = crypto.randomUUID();
  let writerId: string | undefined;
  let owner: string | undefined;
  let handlers: Handlers | undefined;
  let currentState: SyncState | undefined;
  let version = 0;
  let loaded = 0;
  let refreshing: Promise<void> | undefined;

  function send(message: Message) {
    if (!closed) channel.postMessage({ owner, message });
  }
  function announce() {
    if (writer && handlers && ready && !replacing) send({ type: "writer", from: tabId, state: handlers.getSyncState() });
  }
  function finish(id: string, error?: string) {
    const item = waiting.get(id);
    if (!item) return;
    if (error) {
      item.done.reject(new Error(error));
      // Retain the event for a retry after a transient storage failure.
      if (item.request.type === "sync") waiting.delete(id);
      else item.retry = true;
    } else {
      waiting.delete(id);
      item.done.resolve();
      if (item.request.type === "commit" && !writer &&
          ![...waiting.values()].some(p => p.request.type === "commit")) db.progress("saved");
    }
  }
  function request(message: Commit | { type: "sync"; id: string }) {
    const done = deferred();
    waiting.set(message.id, { request: message, done });
    if (message.type === "commit") db.progress("saving");
    send(message);
    return done.promise;
  }
  function resend(item: NonNullable<ReturnType<typeof waiting.get>>) {
    if (item.retry) {
      item.retry = false;
      item.done = deferred();
      void item.done.promise.catch(db.failed);
    }
    send(item.request);
  }
  function refresh() {
    // Read only committed snapshots, never another tab's in-memory image.
    // Rebase still-unacknowledged edits after every asynchronous read.
    if (!handlers || writer || closed) return Promise.resolve();
    refreshing ??= (async () => {
      while (loaded < version && !closed) {
        const target = version;
        const install = await db.load();
        if (closed) return;
        if (target !== version) continue;
        install();
        for (const { request } of waiting.values()) {
          if (request.type === "commit") handlers!.apply(request.payloads, request.local);
        }
        handlers!.refresh();
        loaded = target;
      }
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  }

  channel.onmessage = ({ data }: MessageEvent<{ owner?: string; message: Message }>) => {
    const m = data?.message;
    if (!m || closed) return;
    if (m.type === "hello") return announce();
    if (owner && data.owner !== owner) return;
    if (writer) {
      if (!handlers || (m.type !== "commit" && m.type !== "sync")) return;
      const serve = async () => {
        if (m.type === "commit") handlers!.apply(m.payloads, m.local);
        else await handlers!.sync();
        await db.flush();
      };
      void serve().then(
        () => send({ type: "ack", id: m.id }),
        () => send({ type: "ack", id: m.id, error: "Could not save or sync in the other tab." }),
      );
      return;
    }
    if (m.type === "ack") {
      if (!m.error && waiting.get(m.id)?.request.type === "sync") {
        // An explicit sync must include the newly pulled rows before resolving.
        version++;
        void refresh().then(() => finish(m.id), () => finish(m.id, "Could not refresh local data."));
      } else finish(m.id, m.error);
      return;
    }
    if (m.type === "writer" || m.type === "state") {
      currentState = m.state;
      handlers?.setSyncState(currentState);
      if (m.type === "state") return;
      available.resolve();
      if (writerId === m.from) return;
      writerId = m.from;
      for (const item of waiting.values()) resend(item);
    }
    if (m.type === "saved" || m.type === "writer") {
      version++;
      void refresh().catch(db.failed);
    }
  };

  const election = navigator.locks.request(key + ":writer", { signal: controller.signal }, async () => {
    elected = true;
    available.resolve();
    await connected.promise;
    if (closed) return;
    // The previous writer may have committed just before disappearing.
    // Never persist a stale follower image over that commit.
    if (!writer) {
      version++;
      await refresh();
      writer = true;
      const pending = [...waiting.keys()];
      // Replayed commits were applied while persistence was suppressed.
      await db.flush(true);
      announce();
      for (const id of pending) {
        if (waiting.get(id)?.request.type === "sync") {
          void handlers!.sync().then(() => finish(id), () => finish(id, "Sync failed."));
        } else finish(id);
      }
      handlers!.resume();
    }
    await lifetime.promise;
  });
  void election.catch(error => {
    if (closed) return;
    writer = false;
    for (const item of waiting.values()) item.done.reject(error);
    available.reject(error);
    db.failed(error);
  });
  send({ type: "hello" });
  // A writer that failed during identity initialization cannot answer hello.
  // Bound that wait without ever stealing the lock or creating a new owner.
  const timeout = setTimeout(() => available.reject(new Error(
    "The other tab could not open the database. Close it and try again.",
  )), 15000);
  try {
    await available.promise;
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  writer = elected;
  const replica: LocalReplica = {
    isWriter: () => writer && !closed,
    async start(id, callbacks) {
      owner = id;
      handlers = callbacks;
      if (writer) {
        await db.flush();
      } else {
        if (currentState) handlers.setSyncState(currentState);
        await refresh();
      }
      ready = true;
      announce();
      connected.resolve();
    },
    committed(payloads, local) {
      if (writer) void db.flush().catch(() => undefined);
      else void request({ type: "commit", id: crypto.randomUUID(), payloads, local }).catch(db.failed);
    },
    sync: () => request({ type: "sync", id: crypto.randomUUID() }),
    publishState(state) {
      if (writer && ready) send({ type: "state", from: tabId, state });
    },
    async replaceOwner(action, currentOwner) {
      const message = "Close the other tabs before replacing this device’s data.";
      if (!writer || replacing) throw new Error(message);
      // Stop admitting new followers before checking existing membership.
      // A tab arriving during a restore must wait for the new identity and image.
      replacing = true;
      try {
        const locks = await navigator.locks.query();
        if (locks.held?.filter(lock => lock.name === key).length !== 1) throw new Error(message);
        const result = await action();
        owner = currentOwner();
        await db.flush();
        return result;
      } finally {
        replacing = false;
        announce();
      }
    },
  };
  async function close() {
    closed = true;
    channel.close();
    controller.abort();
    connected.resolve();
    lifetime.resolve();
    await Promise.allSettled([membership, election]);
  }
  return {
    replica,
    saved() { send({ type: "saved" }); },
    async drain() {
      for (const item of waiting.values()) if (item.retry) resend(item);
      await Promise.all([...waiting.values()].map(item => item.done.promise));
    },
    close,
  };
}
