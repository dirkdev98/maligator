import http from "node:http";
import net from "node:net";

// Fixture for tests/native/node-http-cork.test.ts: cork() holds a message's writes until
// the matching uncork(), and end() uncorks fully.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let received = "";

/** The body bytes of a chunked response so far, without its framing. */
function body(text) {
	const start = text.indexOf("\r\n\r\n");
	if (start < 0) return "";
	let data = "";
	let offset = start + 4;
	for (;;) {
		const lineEnd = text.indexOf("\r\n", offset);
		if (lineEnd < 0) return data;
		const size = Number.parseInt(text.slice(offset, lineEnd), 16);
		if (size === 0 || text.length < lineEnd + 2 + size) return data;
		data += text.slice(lineEnd + 2, lineEnd + 2 + size);
		offset = lineEnd + 4 + size;
	}
}

const server = http.createServer(async (req, res) => {
	if (req.url === "/upload") {
		let upload = "";
		req.setEncoding("latin1");
		req.on("data", (chunk) => {
			upload += chunk;
		});
		req.on("end", () => res.end(upload));
		return;
	}
	console.log("fresh", res.writableCorked);
	res.cork();
	res.cork();
	console.log("after two corks", res.writableCorked);
	res.write("a");
	res.write("bb", () => console.log("bb written"));
	await delay(50);
	console.log("body before uncork", JSON.stringify(body(received)));
	res.uncork();
	console.log("after one uncork", res.writableCorked);
	await delay(50);
	console.log("body after one uncork", JSON.stringify(body(received)));
	res.uncork();
	console.log("after two uncorks", res.writableCorked);
	await delay(50);
	console.log("body after two uncorks", JSON.stringify(body(received)));
	res.uncork();
	console.log("after an extra uncork", res.writableCorked);
	res.cork();
	res.cork();
	res.write("ccc");
	res.end("dd", () => console.log("end callback"));
	console.log("after end", res.writableCorked);
});

server.listen(0, "127.0.0.1", () => {
	const socket = net.connect(server.address().port, "127.0.0.1", () => {
		socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
	});
	socket.setEncoding("latin1");
	socket.on("data", (data) => {
		received += data;
		if (!received.endsWith("0\r\n\r\n")) return;
		console.log("final body", JSON.stringify(body(received)));
		socket.destroy();
		upload();
	});
});

function upload() {
	const req = http.request(
		{ port: server.address().port, host: "127.0.0.1", method: "POST", path: "/upload" },
		(res) => {
			let echoed = "";
			res.setEncoding("latin1");
			res.on("data", (chunk) => {
				echoed += chunk;
			});
			res.on("end", () => {
				console.log("upload echoed", JSON.stringify(echoed));
				server.close();
			});
		},
	);
	req.cork();
	console.log("request corked", req.writableCorked);
	req.write("x");
	req.write("yy");
	setTimeout(() => {
		req.uncork();
		console.log("request uncorked", req.writableCorked);
		req.end("z");
	}, 20);
}
