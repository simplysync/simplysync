import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const executable = process.env.CHROMIUM_BIN
  ?? Bun.which("chromium")
  ?? Bun.which("chromium-browser")
  ?? Bun.which("google-chrome");
if (!executable) throw new Error("Set CHROMIUM_BIN to your Chromium or Chrome executable.");

const build = await Bun.build({ entrypoints: [join(import.meta.dir, "page.ts")], target: "browser" });
if (!build.success) throw new AggregateError(build.logs, "Could not bundle acceptance page");
const page = await build.outputs[0].text();
const wasm = Bun.file(Bun.resolveSync("sql.js/dist/sql-wasm.wasm", import.meta.dir));
const profile = await mkdtemp(join(tmpdir(), "simplysync-chromium-"));
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    switch (new URL(request.url).pathname) {
      case "/":
        return new Response('<body><script type="module" src="/page.js"></script>', {
          headers: { "Content-Type": "text/html" },
        });
      case "/page.js":
        return new Response(page, { headers: { "Content-Type": "text/javascript" } });
      case "/sql-wasm.wasm":
        return new Response(wasm, { headers: { "Content-Type": "application/wasm" } });
      default:
        return new Response(null, { status: 404 });
    }
  },
});

interface ProtocolResponse {
  id?: number;
  result?: unknown;
  error?: { message: string };
}

async function connect(url: string) {
  const ws = new WebSocket(url);
  const pending = new Map<number, (message: ProtocolResponse) => void>();
  let sequence = 0;
  ws.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data)) as ProtocolResponse;
    if (message.id !== undefined) pending.get(message.id)?.(message);
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("Could not connect to local Chromium")), { once: true });
  });
  return {
    close: () => ws.close(),
    send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      const id = ++sequence;
      return new Promise<T>((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Chromium did not answer ${method}`));
        }, 120_000);
        pending.set(id, (message) => {
          clearTimeout(timeout);
          pending.delete(id);
          if (message.error) reject(new Error(`${method}: ${message.error.message}`));
          else resolve(message.result as T);
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

type Session = Awaited<ReturnType<typeof connect>>;

async function evaluate<T>(session: Session, expression: string): Promise<T> {
  const result = await session.send<{
    result: { value: T; description?: string };
    exceptionDetails?: { text: string };
  }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(result.result.description ?? result.exceptionDetails.text);
  }
  return result.result.value;
}

async function waitFor<T>(action: () => Promise<T | undefined>, reason: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await action();
    if (result !== undefined) return result;
    await Bun.sleep(100);
  }
  throw new Error(reason);
}

async function runBrowser<T>(action: (session: Session) => Promise<T>): Promise<T> {
  const portFile = join(profile, "DevToolsActivePort");
  await rm(portFile, { force: true });
  const process = Bun.spawn([
    executable!,
    "--headless",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "about:blank",
  ], { stdout: "ignore", stderr: "ignore" });
  let session: Session | undefined;
  try {
    const debuggerUrl = await waitFor(async () => {
      if (process.exitCode !== null) throw new Error(`Chromium exited at startup (${process.exitCode})`);
      try {
        const [port] = (await readFile(portFile, "utf8")).split("\n");
        const response = await fetch(`http://127.0.0.1:${port}/json/list`);
        const targets = await response.json() as { type: string; webSocketDebuggerUrl: string }[];
        return targets.find(({ type }) => type === "page")?.webSocketDebuggerUrl;
      } catch {
        return undefined;
      }
    }, "Timed out waiting for local Chromium to open a page");
    session = await connect(debuggerUrl);
    await session.send("Page.navigate", { url: server.url.href });
    const connected = session;
    await waitFor(async () => (await evaluate(connected, "!!window.acceptance")) || undefined,
      "Timed out loading the Chromium acceptance page");
    return await action(session);
  } finally {
    // Avoid pagehide or an orderly IndexedDB close when checking crash recovery.
    process.kill("SIGKILL");
    session?.close();
    await process.exited;
  }
}

try {
  await runBrowser(session => evaluate(session, "acceptance.verifyTabs()"));
  console.log("Shared tabs converged and persisted through writer handoff.");
  const initial = await runBrowser(async (session) => {
    const result = await evaluate<{ saveMs: number; chunks: number }>(session, "acceptance.seedAndInterrupt()");
    await waitFor(async () => {
      const { started, transactionEnded } = await evaluate<{ started: boolean; transactionEnded: boolean }>(
        session, "acceptance.interruption",
      );
      if (transactionEnded) throw new Error("Write ended before the browser was interrupted");
      return started || undefined;
    }, "Timed out waiting to interrupt the IndexedDB write");
    return result;
  });
  const reopened = await runBrowser(async (session) => {
    await session.send("Network.enable");
    await session.send("Network.emulateNetworkConditions", {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
    });
    return evaluate<{ rows: number }>(session, "acceptance.reopen()");
  });
  console.log(`Migrated legacy snapshots and reopened ${reopened.rows} notes offline after SIGKILL.`);
  console.log(`Initial save used ${initial.chunks} chunks and took ${initial.saveMs} ms.`);
} finally {
  server.stop(true);
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
