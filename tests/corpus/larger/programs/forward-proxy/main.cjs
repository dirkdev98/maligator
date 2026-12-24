const assert = require("node:assert/strict");
const { once } = require("node:events");
const http = require("node:http");
const net = require("node:net");
const { createProxyMiddleware } = require("http-proxy-middleware");

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `127.0.0.1:${server.address().port}`;
}

function createOrigin() {
  return http.createServer(async (request, response) => {
    if (request.url === "/offline") {
      request.socket.destroy();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const target = new URL(request.url, "http://depot.invalid");
    const payload = {
      method: request.method,
      resource: target.pathname.slice(1),
      fragile: target.searchParams.get("fragile") === "yes",
      relay: request.headers["x-relay"],
      body: Buffer.concat(chunks).toString(),
    };
    const status = request.url === "/manifest" ? 200 : 201;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
}

function createLineService() {
  return net.createServer((socket) => {
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const input = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (input === "QUIT") {
          socket.end("BYE\n");
          return;
        }
        const reply = input.startsWith("SCAN ")
          ? "FOUND " + input.slice(5).toUpperCase()
          : "ERR unknown command";
        socket.write(reply + "\n");
      }
    });
  });
}

function createProxy(webOrigin, lineOrigin) {
  const relay = createProxyMiddleware({
    target: "http://" + webOrigin,
    changeOrigin: true,
    xfwd: true,
    on: {
      proxyReq: (forward) => forward.setHeader("x-relay", "dispatch"),
      error(error, request, response) {
        response.writeHead(502, { "content-type": "text/plain" });
        response.end("origin unavailable");
      },
    },
  });
  const server = http.createServer((request, response) => {
    let target;
    try {
      target = new URL(request.url);
    } catch {
      response.writeHead(400).end("absolute URL required");
      return;
    }
    if (target.protocol !== "http:" || target.host !== webOrigin || target.username || target.password) {
      response.writeHead(403).end("origin refused");
      return;
    }
    request.url = target.pathname + target.search;
    void relay(request, response, () => response.writeHead(502).end("origin unavailable"));
  });
  server.on("connect", (request, socket, head) => {
    if (request.url !== lineOrigin) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const upstream = net.connect(Number(lineOrigin.split(":")[1]), "127.0.0.1");
    socket.once("error", () => upstream.destroy());
    upstream.once("error", () => socket.destroy());
    upstream.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
  });
  return server;
}

function request(proxyAddress, method, path, body) {
  const port = Number(proxyAddress.split(":")[1]);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path, method,
      headers: body ? { "content-length": Buffer.byteLength(body) } : {},
    }, async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve([response.statusCode, Buffer.concat(chunks).toString()]);
      } catch (error) {
        reject(error);
      }
    });
    req.once("error", reject);
    req.end(body);
  });
}

async function tunnel(proxyAddress, authority, initial, dialogue) {
  const socket = net.connect(Number(proxyAddress.split(":")[1]), "127.0.0.1");
  await once(socket, "connect");
  socket.setEncoding("utf8");
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n${initial}`);
  let pending = "";
  let status;
  const replies = [];
  for await (const chunk of socket) {
    pending += chunk;
    if (status === undefined) {
      const boundary = pending.indexOf("\r\n\r\n");
      if (boundary < 0) continue;
      status = Number(pending.split(" ")[1]);
      pending = pending.slice(boundary + 4);
      console.log("CONNECT", status);
    }
    let newline;
    while ((newline = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      replies.push(line);
      console.log("tunnel", line);
      const next = dialogue[replies.length - 1];
      if (next !== undefined) socket.write(next + "\n");
    }
  }
  return { status, replies };
}

async function exercise(proxy, origin, line) {
  const url = "http://" + origin;
  const cases = [
    ["GET", "/manifest", 400, "absolute URL required"],
    ["GET", "http://example.invalid/manifest", 403, "origin refused"],
    ["GET", url + "/manifest", 200, { method: "GET", resource: "manifest", fragile: false, relay: "dispatch", body: "" }],
    ["HEAD", url + "/manifest", 200, ""],
    ["GET", url + "/offline", 502, "origin unavailable"],
    ["POST", url + "/parcel", 201, { method: "POST", resource: "parcel", fragile: false, relay: "dispatch", body: "copper" }, "copper"],
    ["POST", url + "/parcel?fragile=yes", 201, { method: "POST", resource: "parcel", fragile: true, relay: "dispatch", body: "glass" }, "glass"],
  ];
  for (const [method, target, status, expected, body] of cases) {
    const [actualStatus, result] = await request(proxy, method, target, body);
    assert.equal(actualStatus, status);
    assert.deepEqual(typeof expected === "string" ? result : JSON.parse(result), expected);
    console.log("proxy", method, actualStatus);
    console.log("response", result || "empty body");
  }
  assert.deepEqual(await tunnel(proxy, origin, "", []), { status: 403, replies: [] });
  assert.deepEqual(await tunnel(proxy, line, "SCAN crate\n", ["SCAN shelf", "UNKNOWN", "QUIT"]), {
    status: 200,
    replies: ["FOUND CRATE", "FOUND SHELF", "ERR unknown command", "BYE"],
  });
  console.log("tunnel closed by upstream");
}

async function main() {
  const originServer = createOrigin();
  const lineServer = createLineService();
  const origin = await listen(originServer);
  const line = await listen(lineServer);
  const proxyServer = createProxy(origin, line);
  const proxy = await listen(proxyServer);
  try {
    await exercise(proxy, origin, line);
  } finally {
    for (const server of [proxyServer, originServer, lineServer]) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
