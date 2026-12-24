import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";

const input = z.discriminatedUnion("type", [
  z.object({ type: z.literal("say"), text: z.string().trim().min(1).max(80) }),
  z.object({ type: z.literal("rename"), name: z.string().min(2).max(20) }),
]);

function createRoom() {
  const members = new Map();
  function broadcast(message) {
    for (const socket of members.keys()) {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    }
  }

  return function accept(socket, name) {
    if ([...members.values()].includes(name)) {
      socket.close(1008, "name taken");
      return;
    }
    members.set(socket, name);
    socket.on("close", () => {
      const current = members.get(socket);
      members.delete(socket);
      broadcast({ type: "left", name: current });
    });
    socket.on("message", (frame, binary) => {
      let payload;
      if (!binary) {
        try {
          payload = JSON.parse(frame.toString());
        } catch {
          payload = null;
        }
      }
      const result = input.safeParse(payload);
      if (!result.success) {
        socket.send(JSON.stringify({ type: "error", reason: "invalid message" }));
        return;
      }

      const message = result.data;
      if (message.type === "say") {
        broadcast({ type: "said", from: members.get(socket), text: message.text });
        return;
      }
      if ([...members.values()].includes(message.name)) {
        socket.send(JSON.stringify({ type: "error", reason: "name taken" }));
        return;
      }
      const previous = members.get(socket);
      members.set(socket, message.name);
      broadcast({ type: "renamed", previous, name: message.name });
    });
    socket.send(JSON.stringify({ type: "welcome", names: [...members.values()] }));
    for (const peer of members.keys()) {
      if (peer !== socket) peer.send(JSON.stringify({ type: "joined", name }));
    }
  };
}

function chatServer(cert, key) {
  const server = createServer({ cert, key }, (request, response) => {
    response.writeHead(426, { "content-type": "text/plain" }).end("websocket required");
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2048 });
  const accept = createRoom();
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, "https://localhost");
    const name = url.searchParams.get("name");
    if (url.pathname !== "/crew" || !name || url.searchParams.get("ticket") !== "day-shift") {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (client) => accept(client, name));
  });
  return { server, wss };
}

function connect(origin, cert, name, ticket = "day-shift") {
  const query = new URLSearchParams({ name, ticket });
  const client = new WebSocket(new URL("/crew?" + query, origin), { ca: cert });
  const messages = [];
  let receive;
  client.on("message", (data) => {
    const message = JSON.parse(data.toString());
    if (receive) {
      const resolve = receive;
      receive = undefined;
      resolve(message);
    } else {
      messages.push(message);
    }
  });
  return {
    client,
    next() {
      if (messages.length) return Promise.resolve(messages.shift());
      return new Promise((resolve) => { receive = resolve; });
    },
    send(message) {
      client.send(JSON.stringify(message));
    },
  };
}

async function expect(peer, label, expected) {
  const actual = await peer.next();
  assert.deepEqual(actual, expected);
  console.log(label, JSON.stringify(actual));
}

async function leave(peer, label) {
  const closed = once(peer.client, "close");
  peer.client.close(1000, "shift over");
  const [code, reason] = await closed;
  assert.equal(code, 1000);
  assert.equal(reason.toString(), "shift over");
  console.log(label, code, reason.toString());
}

async function exercise(origin, cert) {
  const rejected = connect(origin, cert, "Unlisted", "invalid");
  const [error] = await once(rejected.client, "error");
  assert.match(error.message, /403/);
  console.log("invalid ticket", 403);

  const first = connect(origin, cert, "Nia");
  await once(first.client, "open");
  console.log("Nia", "connected over TLS");
  await expect(first, "Nia", { type: "welcome", names: ["Nia"] });
  const second = connect(origin, cert, "Owen");
  await once(second.client, "open");
  console.log("Owen", "connected over TLS");
  await expect(second, "Owen", { type: "welcome", names: ["Nia", "Owen"] });
  await expect(first, "Nia", { type: "joined", name: "Owen" });

  const duplicate = connect(origin, cert, "Nia");
  const [code, reason] = await once(duplicate.client, "close");
  assert.equal(code, 1008);
  assert.equal(reason.toString(), "name taken");
  console.log("duplicate", code, reason.toString());

  second.send({ type: "say", text: "  Lower gate cleared  " });
  const announcement = { type: "said", from: "Owen", text: "Lower gate cleared" };
  await expect(first, "Nia", announcement);
  await expect(second, "Owen", announcement);
  second.client.send("invalid JSON");
  await expect(second, "Owen", { type: "error", reason: "invalid message" });
  second.send({ type: "rename", name: "Nia" });
  await expect(second, "Owen", { type: "error", reason: "name taken" });
  second.send({ type: "rename", name: "Orla" });
  const renamed = { type: "renamed", previous: "Owen", name: "Orla" };
  await expect(first, "Nia", renamed);
  await expect(second, "Orla", renamed);
  first.send({ type: "say", text: "" });
  await expect(first, "Nia", { type: "error", reason: "invalid message" });
  first.send({ type: "say", text: "Copy that" });
  const reply = { type: "said", from: "Nia", text: "Copy that" };
  await expect(first, "Nia", reply);
  await expect(second, "Orla", reply);
  await leave(second, "Orla");
  await expect(first, "Nia", { type: "left", name: "Orla" });
  await leave(first, "Nia");
  console.log("room empty");
}

const [cert, key] = await Promise.all([
  readFile(new URL("./local-cert.pem", import.meta.url)),
  readFile(new URL("./local-key.pem", import.meta.url)),
]);
const { server, wss } = chatServer(cert, key);
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  await exercise(`wss://127.0.0.1:${server.address().port}`, cert);
} finally {
  for (const client of wss.clients) client.terminate();
  await new Promise((resolve) => wss.close(resolve));
  await new Promise((resolve) => server.close(resolve));
}
