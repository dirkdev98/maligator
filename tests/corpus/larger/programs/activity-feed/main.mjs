import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { createParser } from "eventsource-parser";
import { z } from "zod";

const entry = z.object({
  channel: z.enum(["maintenance", "dispatch"]),
  message: z.string().trim().min(4).max(100),
}).strict();

class ActivityLog extends EventEmitter {
  #number = 0;
  #history = [];
  #listeners = new Set();

  append(event) {
    const record = { ...event, cursor: ++this.#number };
    this.#history.push(record);
    for (const notify of this.#listeners) notify(record, "live");
    return record;
  }

  attach(cursor, notify) {
    for (const event of this.#history) {
      if (event.cursor > cursor) notify(event, "replay");
    }
    this.#listeners.add(notify);
    return () => {
      this.#listeners.delete(notify);
      if (this.#listeners.size === 0) this.emit("empty");
    };
  }

  get listeners() {
    return this.#listeners.size;
  }
}

function stream(log, request, response, channel) {
  const previous = request.headers["last-event-id"] ?? "0";
  if (!/^\d{1,8}$/.test(previous)) {
    return response.writeHead(400).end("invalid event cursor");
  }
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  response.write(": connected\nretry: 500\n\n");
  const detach = log.attach(Number(previous), (event, delivery) => {
    if (event.channel !== channel) return;
    const data = JSON.stringify({ message: event.message, delivery });
    response.write(`id: ${event.cursor}\nevent: update\ndata: ${data}\n\n`);
  });
  response.once("close", detach);
}

function createFeed(log) {
  return createServer(async (request, response) => {
    const url = new URL(request.url, "http://activity.invalid");
    if (request.method === "GET" && url.pathname === "/events") {
      const channel = url.searchParams.get("channel");
      if (!entry.shape.channel.safeParse(channel).success) {
        return response.writeHead(404).end("channel missing");
      }
      stream(log, request, response, channel);
      return;
    }
    if (request.method === "POST" && url.pathname === "/events") {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 4096) return response.writeHead(413).end("message too large");
        chunks.push(chunk);
      }
      let data;
      try {
        data = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        return response.writeHead(400).end("invalid JSON");
      }
      const result = entry.safeParse(data);
      if (!result.success) return response.writeHead(422).end("invalid event");
      log.append(result.data);
      response.writeHead(202).end("accepted");
      return;
    }
    response.writeHead(404).end("route missing");
  });
}

async function openFeed(origin, channel, cursor) {
  const response = await fetch(new URL("/events?channel=" + channel, origin), {
    headers: cursor === undefined ? {} : { "last-event-id": cursor },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  console.log("subscribed", channel, cursor === undefined ? "from start" : "resuming");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const messages = [];
  let delay;
  const parser = createParser({
    onEvent(event) {
      messages.push({ cursor: event.id, type: event.event, ...JSON.parse(event.data) });
    },
    onRetry(milliseconds) { delay = milliseconds; },
  });
  return {
    async next(expected, delivery) {
      while (messages.length === 0) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        parser.feed(decoder.decode(value, { stream: true }));
      }
      const event = messages.shift();
      assert.equal(delay, 500);
      assert.equal(event.type, "update");
      assert.equal(event.message, expected);
      assert.equal(event.delivery, delivery);
      console.log("event", channel, delivery, event.message);
      return event.cursor;
    },
    close: () => reader.cancel(),
  };
}

async function exercise(origin) {
  const path = new URL("/events", origin);
  async function publish(data, status, expected) {
    const response = await fetch(path, { method: "POST", body: JSON.stringify(data) });
    assert.equal(response.status, status);
    const result = await response.text();
    assert.equal(result, expected);
    console.log("publish", data.channel, status, result);
  }
  async function invalidFeed(query, status, expected, headers = {}) {
    const response = await fetch(new URL(query, origin), { headers });
    assert.equal(response.status, status);
    assert.equal(await response.text(), expected);
    console.log("subscription refused", status, expected);
  }

  await invalidFeed("/events?channel=unknown", 404, "channel missing");
  await invalidFeed("/events?channel=dispatch", 400, "invalid event cursor", { "last-event-id": "bad" });
  await publish({ channel: "dispatch", message: "" }, 422, "invalid event");
  await publish({ channel: "dispatch", message: "Crate scanned" }, 202, "accepted");
  await publish({ channel: "maintenance", message: "Lift inspected" }, 202, "accepted");
  const feed = await openFeed(origin, "dispatch");
  await feed.next("Crate scanned", "replay");
  await publish({ channel: "maintenance", message: "Belt cleaned" }, 202, "accepted");
  await publish({ channel: "dispatch", message: "Parcel staged" }, 202, "accepted");
  const cursor = await feed.next("Parcel staged", "live");
  await feed.close();
  console.log("first subscription closed");

  await publish({ channel: "dispatch", message: "Courier arrived" }, 202, "accepted");
  const resumed = await openFeed(origin, "dispatch", cursor);
  await resumed.next("Courier arrived", "replay");
  await publish({ channel: "dispatch", message: "Shipment collected" }, 202, "accepted");
  await resumed.next("Shipment collected", "live");
  await resumed.close();
  console.log("resumed subscription closed");

  const maintenance = await openFeed(origin, "maintenance");
  await maintenance.next("Lift inspected", "replay");
  await maintenance.next("Belt cleaned", "replay");
  await maintenance.close();
  console.log("maintenance subscription closed");
}

const log = new ActivityLog();
const server = createFeed(log);
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  await exercise(`http://127.0.0.1:${server.address().port}`);
  if (log.listeners > 0) await once(log, "empty");
} finally {
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
}
assert.equal(log.listeners, 0);
console.log("all subscriptions released");
