import http from "node:http";
import got from "got";
const s = http
	.createServer((q, r) => r.end('{"a":1}'))
	.listen(0, "127.0.0.1", async () => {
		console.log(await got("http://127.0.0.1:" + s.address().port).json());
		s.close();
	});
