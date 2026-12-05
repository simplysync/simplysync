import { expect, test } from "bun:test";
import { createDemoFetch, demoRelayUrl } from "./demo-relay";

test("the docs mailbox deduplicates, pages and isolates encrypted streams inside the tab", async () => {
  let forwarded = 0;
  const network = Object.assign(async () => {
    forwarded++;
    return Response.json({ external: true });
  }, { preconnect: fetch.preconnect });
  const send = createDemoFetch(network);
  const endpoint = demoRelayUrl + "/v1/events";
  const post = (ownerId: string, eventId: string, ciphertext = eventId) => send(endpoint, {
    method: "POST",
    body: JSON.stringify({ ownerId, events: [{ eventId, ciphertext }] }),
  });
  await post("alice", "first");
  await post("alice", "second");
  await post("bob", "private");
  expect(await (await post("alice", "first", "repeated")).json()).toEqual({ accepted: 0, duplicate: 1 });
  const first = await (await send(endpoint + "?ownerId=alice&limit=1")).json();
  expect(first.events).toEqual([{ eventId: "first", ciphertext: "first" }]);
  const page = await (await send(endpoint + "?ownerId=alice&after=1&limit=1")).json();
  expect(page.events).toEqual([{ eventId: "second", ciphertext: "second" }]);
  expect(page.nextCursor).toBe("2");
  expect((await createDemoFetch(network)(endpoint + "?ownerId=alice")).status).toBe(404);
  expect(forwarded).toBe(0);
  expect(await (await send("https://custom.example/v1/events")).json()).toEqual({ external: true });
});
