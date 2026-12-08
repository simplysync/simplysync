import type { SyncFailureKind } from "../../engine-types.js";

export type RelayFailure = {
  kind: SyncFailureKind;
  status?: number;
  message: string;
  retryAt?: string;
};

export const httpError = async (op: string, response: Response): Promise<Error> => {
  const { status } = response;
  const body = status === 429 || status === 413 || status === 403
    ? await response.json().catch(() => null) as { code?: string; resetsAt?: string; error?: string } | null
    : null;
  const message = status === 402 && op === "push"
    ? "The relay is read-only. Local changes are queued until writes resume."
    : body?.code === "owner_limit_reached"
      ? "The relay has no free identity slot. Free a different slot to upload this owner."
      : `${op} failed: ${status}`;
  const retryAt = body?.resetsAt;
  const oversized = body?.code === "push_batch_too_large" || body?.code === "event_too_large" ||
    body?.error === "Payload too large" || body?.error === "Event is too large" ||
    body?.error === "Too many events in one push";
  return Object.assign(new Error(message), {
    status,
    retryAt: retryAt && Number.isFinite(Date.parse(retryAt)) ? retryAt : undefined,
    kind: status === 402 && op === "push"
      ? "readOnly"
      : status === 413 && oversized ? "payloadTooLarge" : undefined,
  });
};

// A 200 whose body is not a pull page. Classified as the relay's fault rather
// than falling through to "unreachable", which a UI reads as being offline.
export const malformedResponse = (op: string): Error => {
  const err = new Error(`${op} returned a malformed response`) as Error & {
    kind?: SyncFailureKind;
  };
  err.kind = "serverError";
  return err;
};

// Terminal kinds need user/operator action (re-auth, free quota, fix request),
// so the poller backs off rather than hammering. rateLimited also backs off
// but is not "terminal" (it self-heals).
export const TERMINAL_KINDS = new Set<SyncFailureKind>([
  "authRejected",
  "quotaExceeded",
  "payloadTooLarge",
  "badRequest",
]);

// Map a thrown sync error to the structured taxonomy. HTTP errors carry a
// status; a fetch that rejects has none (network-level), which we read as
// offline (when the platform tells us) or otherwise unreachable.
export const classifyError = (
  caught: unknown,
): RelayFailure => {
  const status = (caught as { status?: number } | undefined)?.status;
  const message = caught instanceof Error ? caught.message : String(caught);
  const details = caught as Partial<RelayFailure> | undefined;
  const retryAt = details?.retryAt;
  if (details?.kind) return { kind: details.kind, status, message, retryAt };
  // A runtime that ignores the abort reason rejects with a bare AbortError.
  // Only the request deadline aborts relay calls, so that is a timeout.
  if ((caught as { name?: string } | undefined)?.name === "AbortError") {
    return { kind: "timeout", message };
  }
  if (typeof status === "number") {
    let kind: SyncFailureKind = "unknown";
    if (status === 401 || status === 403) kind = "authRejected";
    else if (status === 413) kind = "quotaExceeded";
    else if (status === 429) kind = "rateLimited";
    else if (status >= 500) kind = "serverError";
    else if (status >= 400) kind = "badRequest";
    return { kind, status, message, retryAt };
  }
  const offline =
    typeof navigator !== "undefined" &&
    (navigator as { onLine?: boolean }).onLine === false;
  return { kind: offline ? "offline" : "unreachable", message };
};
