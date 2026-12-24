import http from "node:http";
import { request } from "undici";
const s = http
	.createServer((q, r) => r.end("ok"))
	.listen(0, "127.0.0.1", async () => {
		const { body } = await request("http://127.0.0.1:" + s.address().port);
		console.log(await body.text());
		s.close();
		process.exit(0);
	});
