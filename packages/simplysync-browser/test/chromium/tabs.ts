import { createSync, id, NonEmptyString } from "@simplysync/engine";
import { createEncryptedSecureStorage, createIndexedDbSnapshotStore, createSqlJsDriverFactory, persistNow } from "../../src/index";

const databaseName = "shared-tabs";
export async function openTab(exclusive = false) {
  const statuses: string[] = [];
  const engine = createSync({
    createSqliteDriver: createSqlJsDriverFactory({
      store: createIndexedDbSnapshotStore({ databaseName }),
      ...(exclusive ? { writerLock: "required" as const } : {}),
      onPersistenceStateChange: state => statuses.push(state.status),
      locateFile: () => "/sql-wasm.wasm",
    }),
    secureStorage: createEncryptedSecureStorage({ databaseName }),
  })({ note: { id: id("note"), body: NonEmptyString } }, { name: databaseName, transports: [] });
  await engine.ready;
  const query = engine.createQuery(db =>
    db.selectFrom("note").select("body").where("isDeleted", "=", 0).orderBy("body"));
  return {
    statuses,
    owner: (await engine.appOwner)?.id,
    reset: () => engine.resetAppOwner({ force: true }),
    rows: () => engine.getQueryRows(query).map(row => row.body).join(","),
    add(body: string) {
      const result = engine.insert("note", { body });
      if (!result.ok) throw new Error(result.error.message);
      return persistNow(databaseName);
    },
  };
}

// Frames have independent JS heaps, Web Lock clients and SQLite connections
// but share the origin's IndexedDB, just like two top-level tabs.
export async function verifyTabs() {
  async function open(exclusive = false) {
    const frame = document.createElement("iframe");
    frame.src = "/?tab";
    await new Promise<void>(resolve => {
      frame.onload = () => resolve();
      document.body.append(frame);
    });
    const tab = frame.contentWindow as Window & { acceptance: { openTab: typeof openTab } };
    for (let i = 0; i < 100 && !tab.acceptance; i++) await new Promise(r => setTimeout(r, 20));
    if (!tab.acceptance) throw new Error(tab.document.title || "Frame did not start");
    try {
      return { frame, ...await tab.acceptance.openTab(exclusive) };
    } catch (error) {
      frame.remove();
      throw error;
    }
  }
  const a = await open();
  const excluded = await open(true).then(() => false, error => /another tab/.test(error.message));
  if (!excluded) throw new Error("An exclusive writer entered a shared session");
  const b = await open();
  if (!a.owner || a.owner !== b.owner) throw new Error("Tabs disagree on owner");
  for (const tab of [a, b]) {
    const refused = await tab.reset().then(() => false, error => /other tabs/.test(error.message));
    if (!refused) throw new Error("A shared connection replaced an active owner");
  }
  await Promise.all([a.add("a"), b.add("b")]);
  if (b.statuses.slice(-2).join() !== "saving,saved") throw new Error("Missing follower save acknowledgement");
  for (let i = 0; i < 100 && (a.rows() !== "a,b" || b.rows() !== "a,b"); i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (a.rows() !== "a,b" || b.rows() !== "a,b") throw new Error("Concurrent edits diverged");
  a.frame.remove();
  await b.add("c");
  b.frame.remove();
  const c = await open();
  if (c.owner !== a.owner || c.rows() !== "a,b,c") throw new Error("Lost edits on handoff");
  c.frame.remove();
  return true;
}
