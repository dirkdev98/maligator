const assert = require("node:assert/strict");
const { once } = require("node:events");
const Koa = require("koa");
const Router = require("@koa/router").default;
const { bodyParser } = require("@koa/bodyparser");
const Loki = require("lokijs");
const pino = require("pino");
const { z } = require("zod");

const checkout = z.object({ member: z.string().trim().min(2) }).strict();
const initialTitles = [
  { title: "Glass Harbor", copies: 1 },
  { title: "Understory", copies: 2 },
];

function createCatalog() {
  const db = new Loki("catalog");
  const titles = db.addCollection("titles", { unique: ["title"] });
  const loans = db.addCollection("loans", { indices: ["title", "member"] });
  titles.insert(initialTitles.map((book) => ({ ...book })));
  return { titles, loans };
}

function listing({ loans, titles }) {
  return titles.chain().simplesort("title").data().map(({ title, copies }) => ({
    title,
    available: copies - loans.count({ title }),
  }));
}

function lendingRoutes(catalog) {
  const router = new Router();
  const { loans, titles } = catalog;
  router.get("/books", (context) => {
    context.body = listing(catalog);
  });
  router.get("/members/:member/loans", (context) => {
    context.body = loans.chain().find({ member: context.params.member })
      .simplesort("title").data().map(({ title }) => title);
  });
  router.post("/books/:title/loans", (context) => {
    const result = checkout.safeParse(context.request.body);
    context.assert(result.success, 422, "member required");
    const { member } = result.data;
    const { title } = context.params;
    const book = titles.by("title", title);
    context.assert(book, 404, "title missing");
    context.assert(!loans.findOne({ title, member }), 409, "already borrowed");
    context.assert(loans.count({ title }) < book.copies, 409, "no copies available");
    loans.insert({ title, member });
    context.status = 201;
    context.body = { title, member };
  });
  router.delete("/books/:title/loans/:member", (context) => {
    const loan = loans.findOne(context.params);
    context.assert(loan, 404, "loan missing");
    loans.remove(loan);
    context.status = 204;
  });
  return router;
}

function createApp(catalog) {
  const app = new Koa();
  const logger = pino({ base: null, timestamp: false }, {
    write(line) {
      const { method, status, authorized } = JSON.parse(line);
      console.log("library", method, status, authorized ? "staff" : "guest");
    },
  });
  app.use(async (context, next) => {
    const authorized = context.get("x-branch-role") === "staff";
    try {
      if (context.method !== "GET") context.assert(authorized, 403, "staff access required");
      await next();
    } catch (error) {
      context.status = error.status ?? 500;
      context.body = { error: error.expose ? error.message : "library unavailable" };
    } finally {
      logger.info({ method: context.method, status: context.status, authorized });
    }
  });
  const router = lendingRoutes(catalog);
  app.use(bodyParser({ enableTypes: ["json"] }));
  app.use(router.routes());
  app.use(router.allowedMethods());
  return app;
}

async function exercise(origin) {
  async function send(method, path, status, expected, loan, guest = false) {
    const headers = { "content-type": "application/json" };
    if (!guest) headers["x-branch-role"] = "staff";
    const response = await fetch(new URL(path, origin), {
      method,
      headers,
      body: JSON.stringify(loan),
    });
    assert.equal(response.status, status);
    if (status === 204) {
      assert.equal(await response.text(), "");
      console.log(method, status, "empty body");
      return;
    }
    const actual = await response.json();
    assert.deepEqual(actual, expected);
    console.log(method, status, JSON.stringify(actual));
  }

  const title = "Glass Harbor";
  const otherTitle = "Understory";
  const borrow = "/books/Glass%20Harbor/loans";
  const membersLoans = "/members/Amir/loans";
  await send("GET", "/books", 200, [
    { title, available: 1 },
    { title: otherTitle, available: 2 },
  ], undefined, true);
  await send("POST", borrow, 403, { error: "staff access required" }, { member: "Amir" }, true);
  await send("POST", borrow, 422, { error: "member required" }, { member: "" });
  await send("POST", "/books/Missing/loans", 404, { error: "title missing" }, { member: "Amir" });
  await send("POST", borrow, 201, { title, member: "Amir" }, { member: "Amir" });
  await send("POST", borrow, 409, { error: "already borrowed" }, { member: "Amir" });
  await send("POST", borrow, 409, { error: "no copies available" }, { member: "Jo" });
  await send("GET", membersLoans, 200, [title]);
  await send("GET", "/books", 200, [
    { title, available: 0 },
    { title: otherTitle, available: 2 },
  ]);
  await send("DELETE", borrow + "/Jo", 404, { error: "loan missing" });
  await send("DELETE", borrow + "/Amir", 204);
  await send("GET", membersLoans, 200, []);
  await send("POST", borrow, 201, { title, member: "Jo" }, { member: "Jo" });
}

async function main() {
  const catalog = createCatalog();
  const app = createApp(catalog);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await exercise(`http://127.0.0.1:${server.address().port}`);
    assert.equal(catalog.loans.count(), 1);
    console.log("loans remaining", catalog.loans.count());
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
