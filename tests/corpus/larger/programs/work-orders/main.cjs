const assert = require("node:assert/strict");
const express = require("express");
const pino = require("pino");
const Datastore = require("@seald-io/nedb");
const { z } = require("zod");

const createOrder = z.object({
  summary: z.string().trim().min(3).max(100),
  priority: z.enum(["routine", "urgent"]),
}).strict();

const changeOrder = z.object({
  state: z.enum(["assigned", "done"]),
}).strict();

function publicOrder({ summary, priority, state }) {
  return { summary, priority, state };
}

function routes(orders) {
  const router = express.Router();

  router.get("/", async (req, res) => {
    const filter = req.query.state ? { state: req.query.state } : {};
    const rows = await orders.findAsync(filter).sort({ summary: 1 });
    res.json(rows.map(publicOrder));
  });

  router.post("/", async (req, res) => {
    const input = createOrder.safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: "invalid order" });
    try {
      const row = await orders.insertAsync({ ...input.data, state: "open" });
      return res.status(201).json(publicOrder(row));
    } catch (error) {
      if (error.errorType === "uniqueViolated") {
        return res.status(409).json({ error: "summary already exists" });
      }
      throw error;
    }
  });

  router.get("/:summary", async (req, res) => {
    const row = await orders.findOneAsync(req.params);
    if (!row) return res.status(404).json({ error: "order missing" });
    res.json(publicOrder(row));
  });

  router.patch("/:summary", async (req, res) => {
    const input = changeOrder.safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: "invalid state" });
    const row = await orders.findOneAsync(req.params);
    if (!row) return res.status(404).json({ error: "order missing" });

    const next = { open: "assigned", assigned: "done" }[row.state];
    if (input.data.state !== next) {
      return res.status(409).json({ error: "state transition refused" });
    }
    const result = await orders.updateAsync(
      { ...req.params, state: row.state },
      { $set: { state: next } },
    );
    if (result.numAffected === 0) {
      return res.status(409).json({ error: "order changed concurrently" });
    }
    res.json(publicOrder({ ...row, state: next }));
  });

  return router;
}

function application(orders, logger) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.on("finish", () => logger.info({
      method: req.method,
      status: res.statusCode,
      family: "orders",
    }));
    next();
  });
  app.use(express.json({ limit: "8kb" }));
  app.use("/orders", (req, res, next) => {
    if (req.get("x-workshop") !== "mill") {
      return res.status(403).json({ error: "workshop access required" });
    }
    next();
  }, routes(orders));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const malformed = error.type === "entity.parse.failed";
    const tooLarge = error.type === "entity.too.large";
    const status = malformed ? 400 : tooLarge ? 413 : 500;
    const message = malformed ? "malformed JSON" : tooLarge ? "body too large" : "internal error";
    res.status(status).json({ error: message });
  });
  return app;
}

async function exercise(base) {
  async function send(method, route, status, expected, body, options = {}) {
    const headers = {};
    if (!options.anonymous) headers["x-workshop"] = "mill";
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(new URL(route, base), {
      method,
      headers,
      body: options.raw ? body : JSON.stringify(body),
    });
    const received = await response.json();
    assert.equal(response.status, status);
    assert.deepEqual(received, expected);
    console.log(method, status, JSON.stringify(received));
  }

  const belt = { summary: "Replace belt", priority: "urgent", state: "open" };
  const filter = { summary: "Change filter", priority: "routine", state: "open" };
  const beltRoute = "/orders/Replace%20belt";
  await send("GET", "/orders", 403, { error: "workshop access required" }, undefined, { anonymous: true });
  await send("GET", "/orders", 200, []);
  await send("POST", "/orders", 400, { error: "malformed JSON" }, "{", { raw: true });
  await send("POST", "/orders", 422, { error: "invalid order" }, { summary: "x", priority: "urgent" });
  await send("POST", "/orders", 201, belt, { summary: " Replace belt ", priority: "urgent" });
  await send("POST", "/orders", 409, { error: "summary already exists" }, { summary: belt.summary, priority: belt.priority });
  await send("POST", "/orders", 201, filter, { summary: filter.summary, priority: filter.priority });
  await send("GET", "/orders?state=open", 200, [filter, belt]);
  await send("GET", "/orders/Unknown", 404, { error: "order missing" });
  await send("PATCH", beltRoute, 409, { error: "state transition refused" }, { state: "done" });
  await send("PATCH", beltRoute, 200, { ...belt, state: "assigned" }, { state: "assigned" });
  await send("GET", beltRoute, 200, { ...belt, state: "assigned" });
  await send("PATCH", beltRoute, 200, { ...belt, state: "done" }, { state: "done" });
  await send("GET", "/orders?state=open", 200, [filter]);
}

async function main() {
  const orders = new Datastore({ inMemoryOnly: true });
  await orders.ensureIndexAsync({ fieldName: "summary", unique: true });
  const logger = pino({ base: null, timestamp: false }, {
    write(line) {
      const { method, status, family } = JSON.parse(line);
      console.log("access", family, method, status);
    },
  });
  const app = application(orders, logger);
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", (error) => {
      if (error) reject(error);
      else resolve(listener);
    });
  });
  try {
    await exercise(`http://127.0.0.1:${server.address().port}`);
    assert.equal(await orders.countAsync({ state: "done" }), 1);
    console.log("completed orders", await orders.countAsync({ state: "done" }));
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
