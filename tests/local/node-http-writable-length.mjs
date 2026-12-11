import http from "node:http";

// Fixture for tests/native/node-http-writable-length.test.ts: writableLength counts the
// head with the writes that carry it until they leave, as Node's corked socket does.

const turn = () => new Promise((resolve) => setImmediate(resolve));

const server = http.createServer(async (req, res) => {
	const log = (label) => console.log(req.url, label, res.writableLength);
	if (req.url === "/write") {
		res.write("hello");
		log("after write");
		res.write("world");
		log("after second write");
		await turn();
		log("next turn");
		res.end("!");
		log("after end");
	} else if (req.url === "/write-head") {
		res.writeHead(200, { "content-type": "text/plain" });
		log("after writeHead");
		res.write("abc");
		log("after write");
		await turn();
		log("next turn");
		res.end();
		log("after end");
	} else if (req.url === "/flush-headers") {
		res.flushHeaders();
		log("after flushHeaders");
		res.write("abc");
		log("after write");
		res.end();
		log("after end");
	} else if (req.url === "/content-length") {
		res.setHeader("content-length", 6);
		res.write("abc");
		log("after write");
		await turn();
		log("next turn");
		res.end("def");
		log("after end");
	} else if (req.url === "/corked") {
		res.cork();
		res.write("a");
		res.write("bb");
		log("while corked");
		res.uncork();
		log("after uncork");
		res.end();
	} else {
		res.end("only");
		log("after end");
	}
});

function get(path) {
	return new Promise((resolve) => {
		http.get({ port: server.address().port, host: "127.0.0.1", path }, (res) => {
			res.resume();
			res.on("end", resolve);
		});
	});
}

function upload(label, headers, send) {
	return new Promise((resolve) => {
		const req = http.request(
			{
				port: server.address().port,
				host: "127.0.0.1",
				method: "POST",
				path: "/",
				headers,
			},
			(res) => {
				res.resume();
				res.on("end", resolve);
			},
		);
		send(req, (what) => console.log(label, what, req.writableLength));
	});
}

server.listen(0, "127.0.0.1", async () => {
	for (const path of [
		"/write",
		"/write-head",
		"/flush-headers",
		"/content-length",
		"/corked",
		"/end",
	])
		await get(path);
	await upload("request with a length", { "content-length": 6 }, (req, log) => {
		log("fresh");
		req.write("abc");
		log("after write");
		req.end("def");
	});
	await upload("request with flushed headers", {}, (req, log) => {
		req.flushHeaders();
		log("after flushHeaders");
		req.end();
	});
	server.close();
});
