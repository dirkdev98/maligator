import Koa from "koa";
const app = new Koa();
app.use((c) => {
	c.body = { q: c.query.x };
});
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const { port } = server.address();
const r = await fetch("http://127.0.0.1:" + port + "/a?x=1");
console.log(r.status, await r.text());
server.close();
