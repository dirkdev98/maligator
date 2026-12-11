import http from "node:http";

// Fixture for tests/native/node-http-writable-length.test.ts: writableLength counts the
// head with the writes that carry it until they leave, as Node's corked socket does, and
// the chunk framing of a chunked body. Writes spread over many ticks still leave at once.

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
	} else if (req.url === "/many-ticks") {
		for (let i = 0; i < 20; i++) {
			res.write("y".repeat(1000));
			await turn();
		}
		log("after 20 ticks");
		res.end("tail");
		log("after end");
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
		"/many-ticks",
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
	await upload("chunked request before its socket", {}, (req, log) => {
		req.write("abc");
		log("after write");
		req.write("");
		log("after empty write");
		req.write("x".repeat(300));
		log("after second write");
		req.end("fgh");
		log("after end");
	});
	await upload("corked chunked request", {}, (req, log) => {
		req.cork();
		req.write("abc");
		req.write("de");
		log("while corked");
		req.uncork();
		log("after uncork");
		req.end();
		log("after end");
	});
	await upload("chunked request on its socket", {}, async (req, log) => {
		req.flushHeaders();
		await turn();
		req.write("abc");
		req.write("de");
		log("after writes");
		req.end("fgh");
		log("after end");
	});
	server.close();
});
