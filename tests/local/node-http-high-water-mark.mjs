import { once } from "node:events";
import http from "node:http";

// Fixture for tests/native/node-http-high-water-mark.test.ts: the highWaterMark option
// of http.createServer() and http.request() sets the marks of the messages they make.

function attempt(label, run) {
	try {
		console.log(label, run());
	} catch (error) {
		console.log(label, error.code, error.message);
	}
}

attempt("default server mark", () => http.createServer().highWaterMark);
attempt("server mark", () => http.createServer({ highWaterMark: 100 }).highWaterMark);
attempt(
	"negative server mark",
	() => http.createServer({ highWaterMark: -1 }).highWaterMark,
);
attempt(
	"string server mark",
	() => http.createServer({ highWaterMark: "10" }).highWaterMark,
);
attempt("negative client mark", () => {
	http.request({ port: 1, highWaterMark: -1 });
});

const server = http.createServer({ highWaterMark: 100 }, (req, res) => {
	console.log("server request mark", req.readableHighWaterMark);
	console.log("server response mark", res.writableHighWaterMark);
	res.on("drain", () => {
		console.log("server response drained");
		res.end();
	});
	const below = res.write("x".repeat(150));
	console.log("server write below the mark", below, "needs drain", res.writableNeedDrain);
});

server.listen(0, "127.0.0.1", () => {
	const req = http.request(
		{ port: server.address().port, host: "127.0.0.1", method: "POST", highWaterMark: 50 },
		(res) => {
			console.log("client response mark", res.readableHighWaterMark);
			let length = 0;
			res.on("data", (chunk) => {
				length += chunk.length;
			});
			res.on("end", () => {
				console.log("client response body", length);
				server.close();
			});
		},
	);
	console.log("client request mark", req.writableHighWaterMark);
	console.log("client write below the mark", req.write("y".repeat(60)));
	req.on("drain", () => {
		console.log("client request drained");
		req.end();
	});
});

await once(server, "close");
