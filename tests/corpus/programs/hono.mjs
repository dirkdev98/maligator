import { Hono } from "hono";
const a = new Hono();
a.get("/a/:id", (c) => c.json({ id: c.req.param("id") }));
const r = await a.request("/a/7");
console.log(r.status, await r.text());
