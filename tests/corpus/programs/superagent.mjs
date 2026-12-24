import http from "node:http";
import sa from "superagent";
const s = http
	.createServer((q, r) => r.end("ok"))
	.listen(0, "127.0.0.1", async () => {
		console.log(
			(await sa.get("http://127.0.0.1:" + s.address().port).buffer(true)).status,
		);
		s.close();
	});
