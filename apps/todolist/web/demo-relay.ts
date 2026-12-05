// Only the documentation page opts into this transport. Both devices still
// seal, push, pull and apply real engine envelopes; the mailbox lives in this tab.
export const demoRelayUrl = "https://simplysync-demo.invalid";

interface SealedEvent {
  readonly eventId: string;
}

export function createDemoFetch(networkFetch: typeof fetch): typeof fetch {
  const owners = new Map<string, Map<string, SealedEvent>>();
  const epoch = crypto.randomUUID();

  const dispatch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== demoRelayUrl) return networkFetch(input, init);

    const request = new Request(input, init);
    if (url.pathname !== "/v1/events") return new Response(null, { status: 404 });
    if (request.method === "POST") {
      const { ownerId, events } = await request.json() as { ownerId: string; events: SealedEvent[] };
      const log = owners.get(ownerId) ?? new Map<string, SealedEvent>();
      owners.set(ownerId, log);
      const before = log.size;
      for (const event of events) {
        if (!log.has(event.eventId)) log.set(event.eventId, event);
      }
      const accepted = log.size - before;
      return Response.json({ accepted, duplicate: events.length - accepted });
    }
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const log = owners.get(url.searchParams.get("ownerId") ?? "");
    if (!log) return Response.json({ error: "Unknown owner" }, { status: 404 });
    const after = Number(url.searchParams.get("after") || 0);
    const limit = Number(url.searchParams.get("limit") || 100);
    const events = Array.from(log.values()).slice(after, after + limit);
    return Response.json({ events, nextCursor: String(after + events.length), epoch });
  };
  return Object.assign(dispatch, { preconnect: networkFetch.preconnect });
}
