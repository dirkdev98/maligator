import { serve } from "@hono/node-server";
import { Hono } from "hono";
const a = new Hono();
a.get("/a", (c) => c.text("ok"));
const s = serve({ fetch: a.fetch, port: 0, hostname: "127.0.0.1" }, async (i) => {
	console.log(await (await fetch("http://127.0.0.1:" + i.port + "/a")).text());
	s.close();
});
