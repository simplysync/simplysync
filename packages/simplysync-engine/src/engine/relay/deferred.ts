import type { QueryCache } from "../query-cache.js";
import type { EngineState } from "../state.js";
import type { Store } from "../store.js";
import type { EventAdmission } from "../admission.js";

const DEFERRED_REPLAY_LIMIT = 256;

type DeferredRow = { eventId: string; payloadJson: string };

/**
 * Replays events that were deferred on arrival (unknown schema/table, or a
 * future clock) once they become admissible.
 */
export function createDeferredReplay(
  state: EngineState,
  store: Store,
  admission: EventAdmission,
  queryCache: QueryCache,
) {
  // Apply one bounded page. Opaque schema/table rows stay marked with a NULL
  // retry time and are considered only by the once-per-boot cursor scan.
  // Future-clock rows carry their earliest admissible wall time and are the
  // only rows selected by normal sync passes.
  const replayDeferredRows = (staged: readonly DeferredRow[]): Set<string> => {
    const changed = new Set<string>();
    const { driver } = state;
    if (!driver || staged.length === 0) return changed;
    driver.transaction(() => {
      for (const row of staged) {
        let rawPayload: unknown;
        try {
          rawPayload = JSON.parse(row.payloadJson) as unknown;
        } catch {
          store.dropDeferredEvent(row.eventId);
          continue;
        }
        const outcome = admission.admit(row.eventId, rawPayload, row.payloadJson);
        if (outcome.kind === "applied") changed.add(outcome.table);
      }
    });
    if (changed.size > 0) queryCache.refreshQueries(changed);
    return changed;
  };

  // Sweep every opaque row once per boot, paged so a large backlog never does
  // launch-long work in one transaction. A row this schema can now interpret
  // applies and leaves the queue; the rest stay opaque until a future upgrade.
  // ponytail: rescans permanently-opaque rows on every boot; bring back a
  // durable per-schema cursor if a large opaque backlog ever shows up in boot
  // profiles.
  const replayOpaqueBacklog = (): Set<string> => {
    const changed = new Set<string>();
    let cursor: string | null = null;
    while (true) {
      const page = store.listOpaqueDeferredEvents(cursor, DEFERRED_REPLAY_LIMIT);
      if (page.length === 0) break;
      for (const table of replayDeferredRows(page)) changed.add(table);
      if (page.length < DEFERRED_REPLAY_LIMIT) break;
      cursor = page[page.length - 1]!.eventId;
    }
    return changed;
  };

  const replayDeferredAtBoot = async (): Promise<Set<string>> => {
    const changed = replayOpaqueBacklog();
    for (const table of replayDueDeferred()) changed.add(table);
    return changed;
  };

  const replayDueDeferred = (): Set<string> =>
    replayDeferredRows(
      store.listDueDeferredEvents(Date.now(), DEFERRED_REPLAY_LIMIT),
    );

  return { replayDeferredAtBoot, replayDueDeferred };
}
