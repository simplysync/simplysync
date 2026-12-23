# TodoList web

The React/browser face of the canonical [TodoList app](../README.md). It uses
`@simplysync/react` with the browser SQLite snapshot, secure owner, and
multi-tab adapters.

Run it as a standalone local-only app:

```sh
bun run --cwd apps/todolist/web dev
```

Open <http://localhost:4200>. Enter a relay URL in the app only when you want
the two browser devices to sync beyond local IndexedDB.

Open another tab to see each device’s local edits in both tabs. Both tabs
use the selected relay. The demo disables automatic sync so you can follow
each hop with **Sync Alice** and **Sync Bob**. SimplySync clients normally
sync automatically and opportunistically; the manual sequence is specific to
the teaching demo.

The documentation site also bundles this directory as its interactive demo at
<http://localhost:4200/demo.html> when you run `bun run docs:dev`. That page supplies a disposable relay in the writer tab. Load a sample on Alice, sync Alice and sync Bob to see the same rows without provisioning a server. The standalone app stays local-only until you enter a URL.

Create an independently named app from this exact client source with:

```sh
bun run scaffold web my-app
bun run --cwd apps/my-app dev
```
