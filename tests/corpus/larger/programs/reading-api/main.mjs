import assert from "node:assert/strict";
import { once } from "node:events";
import { buildSchema, graphql, GraphQLError } from "graphql";
import DataLoader from "dataloader";
import express from "express";

const schema = buildSchema(`
  type Author { name: String!, country: String! }
  type Book { title: String!, available: Boolean!, author: Author! }
  type Query { books(available: Boolean): [Book!]!, book(title: String!): Book }
  type Mutation { reserve(title: String!): Book!, release(title: String!): Book! }
`);

const authors = new Map([
  ["shaw", { name: "Ellis Shaw", country: "GB" }],
  ["ito", { name: "Ren Ito", country: "JP" }],
]);

function repository() {
  const books = new Map([
    ["Open Water", { authorKey: "shaw", title: "Open Water", available: true }],
    ["Blue Orchard", { authorKey: "ito", title: "Blue Orchard", available: false }],
    ["High Thread", { authorKey: "shaw", title: "High Thread", available: true }],
  ]);
  return {
    titles(available) {
      return [...books.values()].filter((book) => available === undefined || book.available === available);
    },
    byTitle(title) {
      return books.get(title);
    },
    change(title, available) {
      const book = books.get(title);
      if (!book) throw new GraphQLError("unknown title", { extensions: { code: "MISSING" } });
      if (book.available === available) {
        const message = available ? "book already released" : "book already reserved";
        throw new GraphQLError(message, { extensions: { code: "CONFLICT" } });
      }
      book.available = available;
      return book;
    },
  };
}

function rootValue(db, batch) {
  const authorLoader = new DataLoader(async (keys) => {
    batch.push(keys.join(","));
    return keys.map((key) => authors.get(key) ?? new Error("missing author"));
  });
  const present = (book) => book ? {
    title: book.title,
    available: book.available,
    author: () => authorLoader.load(book.authorKey),
  } : null;
  return {
    books: ({ available }) => db.titles(available).map(present),
    book: ({ title }) => present(db.byTitle(title)),
    reserve: ({ title }) => present(db.change(title, false)),
    release: ({ title }) => present(db.change(title, true)),
  };
}

function createApp(db) {
  const app = express();
  app.use(express.json({ limit: "8kb" }));
  app.post("/reading", async (request, response) => {
    const { query, variables, operationName } = request.body ?? {};
    if (typeof query !== "string" || !query.trim()) {
      return response.status(400).json({ error: "query text required" });
    }
    const batch = [];
    const result = await graphql({
      schema,
      source: query,
      variableValues: variables,
      operationName,
      rootValue: rootValue(db, batch),
    });
    const envelope = { ...result, authorBatches: batch };
    response.status(result.data === undefined && result.errors ? 400 : 200).json(envelope);
  });
  return app;
}

async function exercise(origin) {
  async function send(label, body, status, expected) {
    const response = await fetch(new URL("/reading", origin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status);
    const result = await response.json();
    if (expected.errors) {
      assert.deepEqual(result.errors.map(({ message }) => message), expected.errors);
    } else {
      assert.equal(result.errors, undefined);
    }
    assert.deepEqual(result.data, expected.data);
    assert.deepEqual(result.authorBatches, expected.batches);
    if (expected.error) assert.equal(result.error, expected.error);
    console.log(label, "http", status);
    if (result.data !== undefined) console.log("data", JSON.stringify(result.data));
    if (result.error) console.log("error", result.error);
    for (const error of result.errors ?? []) {
      console.log("error", error.extensions?.code ?? "QUERY", error.message);
    }
    if (result.authorBatches?.length) console.log("author batch", result.authorBatches.join(";"));
  }

  const first = { title: "Open Water", author: { name: "Ellis Shaw" } };
  const second = { title: "Blue Orchard", author: { name: "Ren Ito" } };
  const third = { title: "High Thread", author: { name: "Ellis Shaw" } };
  await send("missing query", {}, 400, { error: "query text required" });
  await send("validation", { query: "{ books { pages } }" }, 400, {
    errors: ['Cannot query field "pages" on type "Book".'],
    batches: [],
  });
  await send("catalog", { query: "{ books { title author { name } } }" }, 200, {
    data: { books: [first, second, third] },
    batches: ["shaw,ito"],
  });
  await send("available", {
    query: "query Browse($visible: Boolean!) { books(available: $visible) { title author { name } } }",
    variables: { visible: true },
  }, 200, { data: { books: [first, third] }, batches: ["shaw"] });
  await send("reserve", {
    query: "mutation Hold($title: String!) { reserve(title: $title) { title available } }",
    variables: { title: first.title },
  }, 200, { data: { reserve: { title: first.title, available: false } }, batches: [] });
  await send("reserve again", { query: 'mutation { reserve(title: "Open Water") { title } }' }, 200, {
    data: null, errors: ["book already reserved"], batches: [],
  });
  await send("release", { query: 'mutation { release(title: "Blue Orchard") { title available } }' }, 200, {
    data: { release: { title: second.title, available: true } }, batches: [],
  });
  await send("missing book", { query: '{ book(title: "Unknown") { title } }' }, 200, {
    data: { book: null }, batches: [],
  });
  await send("named operation", {
    query: 'query All { books { title } } query Selected { books(available: true) { title } }',
    operationName: "Selected",
  }, 200, { data: { books: [{ title: second.title }, { title: third.title }] }, batches: [] });
}

const app = createApp(repository());
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  await exercise(`http://127.0.0.1:${server.address().port}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
}
