import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { open } from "lowdb";
import pino from "pino";
import { z } from "zod";

type Edition = { slug: string; title: string; state: "draft" | "public" };
type Journal = { editions: Edition[] };

const submission = z.object({
  slug: z.string().regex(/^[a-z]+(?:-[a-z]+)*$/),
  title: z.string().trim().min(4),
}).strict();

function openJournal(filename: string) {
  return open<Journal>(filename, { editions: [] });
}

function newsletter(db: ReturnType<typeof openJournal>) {
  const api = new Hono();
  const logger = pino({ base: null, timestamp: false }, {
    write(line) {
      const entry = JSON.parse(line);
      console.log("newsletter", entry.method, entry.status);
    },
  });
  api.use("*", async (context, next) => {
    await next();
    context.header("cache-control", "no-store");
    logger.info({ method: context.req.method, status: context.res.status });
  });
  api.use("/editor/*", async (context, next) => {
    if (context.req.header("x-desk") !== "culture") {
      return context.json({ error: "editor access required" }, 403);
    }
    await next();
  });
  api.get("/editions", (context) => {
    const editions = db.data.editions.filter((entry) => entry.state === "public");
    return context.json(editions.map(({ slug, title }) => ({ slug, title })));
  });
  api.get("/editor/editions", (context) => context.json(db.data.editions));
  api.post("/editor/editions", async (context) => {
    const payload = await context.req.json().catch(() => undefined);
    const result = submission.safeParse(payload);
    if (!result.success) return context.json({ error: "invalid edition" }, 422);
    if (db.data.editions.some(({ slug }) => slug === result.data.slug)) {
      return context.json({ error: "slug already used" }, 409);
    }
    const edition: Edition = { ...result.data, state: "draft" };
    db.update(({ editions }) => editions.push(edition));
    return context.json(edition, 201);
  });
  api.post("/editor/editions/:slug/publish", async (context) => {
    const slug = context.req.param("slug");
    const edition = db.data.editions.find((entry) => entry.slug === slug);
    if (edition === undefined) return context.json({ error: "edition missing" }, 404);
    if (edition.state === "public") return context.json({ error: "already published" }, 409);
    db.update(({ editions }) => {
      const draft = editions.find((entry) => entry.slug === slug);
      assert(draft);
      draft.state = "public";
    });
    return context.json(edition);
  });
  api.delete("/editor/editions/:slug", (context) => {
    const slug = context.req.param("slug");
    const edition = db.data.editions.find((entry) => entry.slug === slug);
    if (edition === undefined) return context.json({ error: "edition missing" }, 404);
    if (edition.state === "public") {
      return context.json({ error: "published editions cannot be discarded" }, 409);
    }
    db.update((draft) => {
      draft.editions = draft.editions.filter((entry) => entry.slug !== slug);
    });
    return context.json({ discarded: edition.slug });
  });
  return api;
}

async function startNewsletter(filename: string) {
  const db = openJournal(filename);
  const api = newsletter(db);
  const server = serve({
    fetch: api.fetch,
    hostname: "127.0.0.1",
    port: 0,
  });
  try {
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    return { origin: `http://127.0.0.1:${address.port}`, server, db };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function exercise(origin: string) {
  async function send(method: string, route: string, status: number, expected: unknown, data?: unknown, guest = false) {
    const headers = new Headers({ "content-type": "application/json" });
    if (!guest) headers.set("x-desk", "culture");
    const response = await fetch(new URL(route, origin), {
      method,
      headers,
      body: JSON.stringify(data),
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.deepEqual(body, expected);
    console.log(method, status, JSON.stringify(body));
  }

  const draft: Edition = { slug: "river-walk", title: "River Walk", state: "draft" };
  const published = { ...draft, state: "public" };
  const create = { slug: draft.slug, title: draft.title };
  const editor = "/editor/editions";
  const publish = editor + "/river-walk/publish";
  await send("GET", "/editions", 200, []);
  await send("GET", editor, 403, { error: "editor access required" }, undefined, true);
  await send("POST", editor, 422, { error: "invalid edition" }, { slug: "River Walk", title: "Walk" });
  await send("POST", editor, 201, draft, create);
  await send("GET", "/editions", 200, []);
  await send("GET", editor, 200, [draft]);
  await send("POST", editor, 409, { error: "slug already used" }, create);
  await send("POST", editor + "/unknown/publish", 404, { error: "edition missing" });
  await send("POST", publish, 200, published);
  await send("POST", publish, 409, { error: "already published" });
  await send("GET", "/editions", 200, [create]);
  await send("DELETE", editor + "/river-walk", 409, { error: "published editions cannot be discarded" });
  const unused = { slug: "old-programme", title: "Old Programme" };
  await send("POST", editor, 201, { ...unused, state: "draft" }, unused);
  await send("DELETE", editor + "/old-programme", 200, { discarded: unused.slug });
  await send("GET", editor, 200, [published]);
}

const directory = await mkdtemp(join(tmpdir(), "newsletter-"));
try {
  const filename = join(directory, "editions.jsonl");
  const { origin, server, db } = await startNewsletter(filename);
  try {
    await exercise(origin);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    db.close();
  }
  const stored = openJournal(filename);
  try {
    assert.equal(stored.data.editions.length, 1);
    assert.equal(stored.data.editions[0]?.state, "public");
    console.log("persisted", stored.data.editions[0]?.state);
  } finally {
    stored.close();
  }
} finally {
  await rm(directory, { force: true, recursive: true });
}
