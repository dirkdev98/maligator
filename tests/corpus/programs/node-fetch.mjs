import http from "node:http";
import f from "node-fetch";
const s = http
	.createServer((q, r) => r.end("ok"))
	.listen(0, "127.0.0.1", async () => {
		console.log(await (await f("http://127.0.0.1:" + s.address().port)).text());
		s.close();
	});
