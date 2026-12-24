import Fastify from "fastify";
const f = Fastify();
f.get(
	"/a",
	{
		schema: {
			response: { 200: { type: "object", properties: { x: { type: "string" } } } },
		},
	},
	async (q) => ({ x: q.query.x, y: 1 }),
);
const r = await f.inject("/a?x=1");
console.log(r.statusCode, r.body);
await f.close();
