import { createHlc, getHlcAdmissibility, parseHlc } from "@simplysync/protocol";
import type { EngineState } from "./state.js";
import type { Store } from "./store.js";

export type Clock = ReturnType<typeof createClock>;

/**
 * The hybrid logical clock. Persists its high-water mark to `_sync_meta` so the
 * clock stays monotonic across restarts (a backward wall clock or a restart that
 * reset `hlcTime` to 0 could otherwise mint HLCs that sort below existing rows —
 * LWW would then discard the newer edit).
 *
 * `observeHlc` is the HLC "receive" step: it absorbs the physical time of every
 * remote HLC we pull so a later local write can never mint an HLC that sorts
 * below an edit we've already seen (e.g. one stamped by a device whose wall
 * clock runs ahead). Without it that edit would silently lose the LWW compare.
 * The Swift engine does the same on its apply path so the two stay convergent.
 *
 * Two guards keep a single bad device from poisoning the whole fleet (plan 010):
 *  - `MAX_DRIFT_MS` bounds how far `observeHlc` will raise the high-water mark
 *    for a *remote* time. All of an owner's events come from that owner's own
 *    devices, so without a bound one device with a far-future wall clock would
 *    mint far-future HLCs that every peer absorbs on pull, permanently
 *    detaching the fleet from wall-clock time. 5 minutes is a generous bound on
 *    real clock skew (NTP-class drift is seconds, not minutes) while still
 *    rejecting "clock reset to year 2099" style corruption. Times beyond the
 *    bound are ignored — same defensive posture as a malformed HLC.
 *  - `HLC_COUNTER_MAX` guards the counter that `nextHlc` increments on repeat
 *    writes within the same millisecond. `createHlc` encodes the counter in a
 *    fixed 4-digit base-36 field (`packages/simplysync-protocol/src/index.ts`);
 *    widening it would change every stored HLC's string length and break the
 *    fixed-width lexical ordering the whole system relies on. Instead, once the
 *    counter would overflow the field, logical time rolls forward by 1ms and
 *    the counter resets to 0 — standard HLC "counter rollover advances logical
 *    time" behavior. This can put `hlcTime` slightly ahead of the wall clock
 *    under sustained high-frequency writes; that's expected and self-correcting
 *    (the next `nextHlc` call folds the wall clock back in via `Math.max`).
 */
const HLC_COUNTER_MAX = 36 ** 4 - 1; // createHlc pads the counter to 4 base-36 digits

/**
 * The clock needs somewhere durable to keep its high-water mark, and nothing
 * else the Store offers. Naming that as its own parameter type keeps the
 * dependency honest — and lets a test hand the clock two functions instead of
 * casting a stub through `as unknown as Store`.
 */
export type ClockHighWaterMarkStore = Pick<
  Store,
  "clockHighWaterMark" | "setClockHighWaterMark"
>;

export function createClock(
  state: EngineState,
  store: ClockHighWaterMarkStore,
) {
  const persist = (): void => {
    store.setClockHighWaterMark(state.hlcTime, state.hlcCounter);
  };

  const nextHlc = (): string => {
    const now = Date.now();
    let nextTime = Math.max(now, state.hlcTime);
    let nextCounter = nextTime === state.hlcTime ? state.hlcCounter + 1 : 0;
    if (nextCounter > HLC_COUNTER_MAX) {
      // Counter rollover: the 4-digit base-36 field can't hold this value.
      // Advance logical time by 1ms and reset the counter rather than widening
      // the field (see the class doc above).
      nextTime += 1;
      nextCounter = 0;
    }
    state.hlcCounter = nextCounter;
    state.hlcTime = nextTime;
    persist();
    return createHlc(state.deviceId || "local", nextTime, nextCounter);
  };

  const observeHlc = (remote: string): boolean => {
    if (getHlcAdmissibility(remote) !== "admissible") return false;
    const parsed = parseHlc(remote);
    if (!parsed) return false;
    const { millis, counter: c } = parsed;
    // Raise the high-water mark; nextHlc() folds in the wall clock via Math.max,
    // so it's enough to ensure (hlcTime, hlcCounter) is >= the observed value.
    if (millis > state.hlcTime) {
      state.hlcTime = millis;
      state.hlcCounter = c;
    } else if (millis === state.hlcTime && c > state.hlcCounter) {
      state.hlcCounter = c;
    } else {
      return true; // already at or above the observed time — still acceptable
    }
    persist();
    return true;
  };

  return { nextHlc, observeHlc };
}
