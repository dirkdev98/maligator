import http from "node:http";
import axios from "axios";
const s = http
	.createServer((q, r) => r.end(JSON.stringify({ u: q.url })))
	.listen(0, "127.0.0.1", async () => {
		console.log((await axios.get("http://127.0.0.1:" + s.address().port + "/a")).data);
		s.close();
	});
