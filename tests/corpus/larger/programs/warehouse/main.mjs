import assert from "node:assert/strict";
import Fastify, { LogController } from "fastify";
import formbody from "@fastify/formbody";
import { MemoryLevel } from "memory-level";
import pino from "pino";
import PQueue from "p-queue";

const sku = { type: "string", pattern: "^[a-z][a-z-]+$" };
const input = {
  type: "object",
  required: ["sku", "quantity"],
  additionalProperties: false,
  properties: { sku, quantity: { type: "integer", minimum: 1, maximum: 100 } },
};
const bins = new MemoryLevel({ valueEncoding: "json" });

async function inventory() {
  const counts = [];
  for await (const [sku, quantity] of bins.iterator()) {
    counts.push({ sku, quantity });
  }
  return counts;
}

async function registerInventory(app) {
  const writes = new PQueue({ concurrency: 1 });
  app.get("/stock", async () => ({ bins: await inventory() }));

  app.get("/stock/:sku", {
    schema: { params: { type: "object", properties: { sku }, required: ["sku"] } },
  }, async (request, reply) => {
    const quantity = await bins.get(request.params.sku);
    if (quantity === undefined) return reply.code(404).send({ error: "unknown bin" });
    return { sku: request.params.sku, quantity };
  });

  app.post("/restock", {
    schema: { body: input },
  }, (request, reply) => writes.add(async () => {
    const { sku, quantity } = request.body;
    const current = await bins.get(sku);
    const total = (current ?? 0) + quantity;
    if (total > 100) return reply.code(409).send({ error: "bin capacity exceeded" });
    await bins.put(sku, total);
    return reply.code(current === undefined ? 201 : 200).send({ sku, quantity: total });
  }));

  app.post("/transfer", {
    schema: {
      body: {
        type: "object",
        required: ["from", "to", "quantity"],
        additionalProperties: false,
        properties: { from: sku, to: sku, quantity: input.properties.quantity },
      },
    },
  }, (request, reply) => writes.add(async () => {
    const { from, to, quantity } = request.body;
    if (from === to) return reply.code(422).send({ error: "choose different bins" });
    const [available, destination] = await bins.getMany([from, to]);
    if (available === undefined || available < quantity) {
      return reply.code(409).send({ error: "insufficient stock" });
    }
    const moved = (destination ?? 0) + quantity;
    if (moved > 100) return reply.code(409).send({ error: "bin capacity exceeded" });
    await bins.batch([
      { type: "put", key: from, value: available - quantity },
      { type: "put", key: to, value: moved },
    ]);
    return { from: available - quantity, to: moved };
  }));
}

function createServer() {
  const loggerInstance = pino({ base: null, timestamp: false }, {
    write(line) {
      const entry = JSON.parse(line);
      if (entry.msg === "inventory response") {
        console.log("warehouse", entry.method, entry.status);
      }
    },
  });
  const app = Fastify({ loggerInstance, logController: new LogController({ disableRequestLogging: true }) });
  app.register(formbody);
  app.addHook("onRequest", async (request, reply) => {
    if (request.headers["x-warehouse"] !== "packing") {
      return reply.code(401).send({ error: "missing warehouse access" });
    }
  });
  app.addHook("onResponse", async (request, reply) => {
    request.log.info({
      method: request.method,
      status: reply.statusCode,
    }, "inventory response");
  });
  app.setErrorHandler((error, request, reply) => {
    const invalid = Boolean(error.validation);
    return reply.code(invalid ? 400 : 500).send({
      error: invalid ? "validation failed" : "inventory unavailable",
    });
  });
  app.register(registerInventory);
  return app;
}

async function exercise(origin) {
  async function send(path, status, body, options = {}) {
    const method = options.data === undefined ? "GET" : "POST";
    const headers = options.guest ? {} : { "x-warehouse": "packing" };
    if (method === "POST") {
      headers["content-type"] = options.form
        ? "application/x-www-form-urlencoded"
        : "application/json";
    }
    const response = await fetch(new URL(path, origin), {
      method,
      headers,
      body: options.form ? new URLSearchParams(options.data) : JSON.stringify(options.data),
    });
    const actual = await response.json();
    assert.equal(response.status, status);
    assert.deepEqual(actual, body);
    console.log(method, status, JSON.stringify(actual));
  }

  await send("/stock", 401, { error: "missing warehouse access" }, { guest: true });
  await send("/stock", 200, { bins: [] });
  await send("/restock", 400, { error: "validation failed" }, { data: { sku: "bolts", quantity: 0 } });
  await send("/restock", 201, { sku: "bolts", quantity: 15 }, {
    form: true,
    data: { sku: "bolts", quantity: 15 },
  });
  await send("/restock", 200, { sku: "bolts", quantity: 20 }, { data: { sku: "bolts", quantity: 5 } });
  await send("/restock", 409, { error: "bin capacity exceeded" }, { data: { sku: "bolts", quantity: 90 } });
  await send("/stock/gaskets", 404, { error: "unknown bin" });
  await send("/transfer", 422, { error: "choose different bins" }, {
    data: { from: "bolts", to: "bolts", quantity: 1 },
  });
  await send("/transfer", 409, { error: "insufficient stock" }, {
    data: { from: "bolts", to: "returns", quantity: 21 },
  });
  await send("/transfer", 200, { from: 17, to: 3 }, { data: { from: "bolts", to: "returns", quantity: 3 } });
  await send("/stock/returns", 200, { sku: "returns", quantity: 3 });
  await send("/stock", 200, { bins: [{ sku: "bolts", quantity: 17 }, { sku: "returns", quantity: 3 }] });
}

const app = createServer();
await bins.open();
try {
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  await exercise(address);
} finally {
  await app.close();
  await bins.close();
}
