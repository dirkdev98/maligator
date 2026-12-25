// A ServerResponse without a connection of node:http's, on streams of the program's own.
const http = require("node:http");
const net = require("node:net");
const { Readable, Writable } = require("node:stream");

const later = (ms = 10) => new Promise((done) => setTimeout(done, ms));
const plain = (text) => text.replace(/Date: [^\r]*/g, "Date: X");
const request = (fields) => ({
	method: "GET",
	httpVersionMajor: 1,
	httpVersionMinor: 1,
	headers: {},
	...fields,
});

function sink({ delay = 0, highWaterMark } = {}) {
	const stream = new Writable({
		highWaterMark,
		write(chunk, _encoding, done) {
			stream.bytes += chunk.toString("latin1");
			if (delay === 0) done();
			else if (delay < Infinity) setTimeout(done, delay);
		},
	});
	stream.bytes = "";
	return stream;
}

function traced(response, log) {
	for (const event of ["socket", "prefinish", "finish", "close", "drain", "error"])
		response.on(event, () => log.push(event));
	return response;
}

const refusal = (run) => {
	try {
		return run();
	} catch (error) {
		return `${error.name} ${error.code} ${error.message}`;
	}
};

const handlers = {
	sole: (_, response) => response.end("hello"),
	empty: (_, response) => response.end(),
	chunks(_, response) {
		response.setHeader("X-One", ["a", "b"]);
		response.write("one");
		response.write(Buffer.from("two"));
		response.write("three");
		setTimeout(() => response.end("é"), 5);
	},
	length(_, response) {
		response.setHeader("Content-Length", 6);
		response.write("abc");
		response.end("def");
	},
	head(_, response) {
		response.write("unsent");
		response.end("unsent");
	},
	noContent(_, response) {
		response.statusCode = 204;
		response.end("unsent");
	},
	noContentChunked(_, response) {
		response.writeHead(204, { "Transfer-Encoding": "chunked" });
		response.end();
	},
	notModified(_, response) {
		response.writeHead(304, "Same", ["ETag", '"1"']);
		response.end();
	},
	trailers(_, response) {
		response.writeHead(200, { Trailer: "X-Sum" });
		response.write("body");
		response.addTrailers({ "X-Replaced": "1" });
		response.addTrailers({ "X-Sum": "9", "X-Many": ["1", "2"] });
		response.end();
	},
	trailersWithEnd(_, response) {
		response.setHeader("Trailer", "X-Sum");
		response.addTrailers([["X-Sum", "9"]]);
		response.end("body");
	},
	trailersUnframed(_, response) {
		response.setHeader("Content-Length", 4);
		response.addTrailers({ "X-Sum": "9" });
		response.end("body");
	},
	interim(_, response) {
		response.writeContinue();
		response.writeProcessing();
		response.writeEarlyHints({ link: "</a.css>; rel=preload" });
		response.end("final");
	},
	flushed(_, response) {
		response.flushHeaders();
		setTimeout(() => response.end("later"), 5);
	},
	large(_, response) {
		response.write("a".repeat(100_000));
		response.end("b".repeat(100_000));
	},
};

/** Its three chunks go to whatever `move` puts below the response before each of them. */
async function inThreeParts(response, move = () => {}) {
	for (const part of ["one", "two", "three"]) {
		move(part);
		response.write(part);
		await later();
	}
	response.end();
}

async function closedEarly(response) {
	response.on("error", () => {});
	response.write("one");
	await later();
	response.write("two");
	await later();
	response.socket.destroy();
	response.write("three");
	response.end();
}

/** The bytes a real connection carries for `handler`. */
async function overConnection(name, handler) {
	const server = http.createServer((incoming, response) => {
		response.setHeader("Connection", "close");
		handler(incoming, response);
	});
	await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
	const socket = net.connect(server.address().port, "127.0.0.1");
	let bytes = "";
	socket.setEncoding("latin1");
	socket.on("data", (chunk) => {
		bytes += chunk;
	});
	const method = name === "head" ? "HEAD" : "GET";
	socket.write(`${method} / HTTP/1.1\r\nHost: example.test\r\n\r\n`);
	await new Promise((done) => socket.on("close", done));
	server.close();
	return plain(bytes);
}

const scenarios = {
	async sameBytes() {
		for (const [name, handler] of Object.entries(handlers)) {
			const expected = await overConnection(name, handler);
			const socket = sink({ delay: 1, highWaterMark: 8 });
			const incoming = request({ method: name === "head" ? "HEAD" : "GET" });
			const response = new http.ServerResponse(incoming);
			response.setHeader("Connection", "close");
			response.assignSocket(socket);
			const finished = new Promise((done) => response.on("finish", done));
			handler(incoming, response);
			await finished;
			const bytes = plain(socket.bytes);
			console.log(
				name,
				bytes === expected,
				bytes.length > 400 ? bytes.length : JSON.stringify(bytes),
			);
		}
	},
	async lifecycle() {
		const log = [];
		const response = traced(new http.ServerResponse(request()), log);
		const socket = sink();
		console.log(response.socket, response.shouldKeepAlive, response.req.method);
		response.assignSocket(socket);
		console.log(
			response.socket === socket,
			response.connection === socket,
			socket._httpMessage === response,
		);
		response.write("one", () => log.push("written"));
		response.end("two", () => log.push("ended"));
		console.log(
			response.finished,
			response.writableEnded,
			response.writableFinished,
			response.headersSent,
		);
		await later();
		console.log(log.join(), response.writableFinished, response.destroyed);
		console.log(
			plain(socket.bytes) === plain(`${response._header}6\r\nonetwo\r\n0\r\n\r\n`),
			plain(socket.bytes),
		);
		response.end((error) => console.log(error.code));
		response.write("late", (error) => log.push(error.code));
		await later();
		console.log(log.slice(-2).join());
	},
	async unassigned() {
		const log = [];
		const response = traced(new http.ServerResponse(request()), log);
		console.log(
			response.write("one"),
			response.writableLength > 100,
			response.writableHighWaterMark,
		);
		console.log(response.write("x".repeat(70_000)), response.writableNeedDrain);
		const socket = sink({ highWaterMark: 200_000 });
		response.assignSocket(socket);
		console.log(response.writableLength, response.writableNeedDrain, log.join());
		response.end("two");
		await later();
		console.log(socket.bytes.endsWith("3\r\ntwo\r\n0\r\n\r\n"), log.join());

		const queued = new http.ServerResponse(request());
		const events = [];
		traced(queued, events);
		queued.end("all of it");
		console.log(queued.writableEnded, queued.writableFinished, events.join());
		const second = sink();
		queued.assignSocket(second);
		await later();
		console.log(plain(second.bytes), events.join());
	},
	async backpressure() {
		const response = new http.ServerResponse(request());
		const socket = sink({ delay: 2, highWaterMark: 32 });
		response.assignSocket(socket);
		// Whoever assigns the stream forwards its 'drain', as node:http does for its own.
		socket.on("drain", () => response.emit("drain"));
		console.log(
			response.writableHighWaterMark,
			response.write("first"),
			response.writableNeedDrain,
		);
		await new Promise((done) => {
			response.on("finish", done);
			Readable.from(Array.from({ length: 50 }, (_, i) => `part ${i} `)).pipe(response);
		});
		const body = socket.bytes.slice(socket.bytes.indexOf("\r\n\r\n") + 4);
		console.log(body.match(/part \d+ /g).length, body.endsWith("0\r\n\r\n"));
	},
	async twoStreams() {
		const log = [];
		const response = traced(new http.ServerResponse(request()), log);
		const first = sink();
		const second = sink();
		response.assignSocket(first);
		response.write("one");
		await later();
		response.detachSocket(first);
		console.log(response.socket, first._httpMessage, first.listenerCount("close"));
		response.write("two");
		first.destroy();
		await later();
		response.assignSocket(second);
		response.end("three");
		await later();
		console.log(
			first.bytes.endsWith("3\r\none\r\n"),
			second.bytes === "3\r\ntwo\r\n5\r\nthree\r\n0\r\n\r\n",
			log.join(),
		);

		const parts = new http.ServerResponse(request());
		const streams = { one: sink(), two: sink() };
		parts.setHeader("Connection", "close");
		await inThreeParts(parts, (part) => {
			if (!(part in streams)) return;
			if (parts.socket) parts.detachSocket(parts.socket);
			parts.assignSocket(streams[part]);
		});
		await later();
		const joined = plain(streams.one.bytes + streams.two.bytes);
		console.log(
			joined === (await overConnection("twoStreams", (_, over) => inThreeParts(over))),
			JSON.stringify(joined),
		);

		const shared = sink();
		for (const body of ["r1", "r2"]) {
			const each = new http.ServerResponse(request());
			each.assignSocket(shared);
			each.end(body);
			await later();
			each.detachSocket(shared);
		}
		console.log(plain(shared.bytes), shared.listenerCount("close"));
	},
	async corked() {
		const response = new http.ServerResponse(request());
		const socket = sink();
		response.assignSocket(socket);
		response.cork();
		response.write("a");
		await later();
		response.write("b");
		console.log(response.writableCorked, socket.bytes);
		response.uncork();
		await later();
		console.log(socket.bytes.endsWith("2\r\nab\r\n"), response.writableCorked);
		response.end();
		await later();
		console.log(socket.bytes.endsWith("0\r\n\r\n"));
	},
	async earlyClose() {
		const log = [];
		const response = traced(new http.ServerResponse(request()), log);
		const socket = sink({ delay: Infinity });
		response.assignSocket(socket);
		response.write("one");
		await later(1);
		response.write("two", (error) => log.push(`buffered ${error.code}`));
		await later(1);
		socket.destroy();
		await later();
		console.log(response.destroyed, response.writableFinished);
		console.log(response.write("three", (error) => log.push(`late ${error.code}`)));
		await later();
		console.log(
			log
				.filter((entry) => entry !== "prefinish")
				.sort()
				.join(),
		);

		const closed = new http.ServerResponse(request());
		const written = sink();
		closed.setHeader("Connection", "close");
		closed.assignSocket(written);
		await closedEarly(closed);
		await later();
		const bytes = plain(written.bytes);
		console.log(
			bytes === (await overConnection("earlyClose", (_, over) => closedEarly(over))),
			JSON.stringify(bytes),
		);

		const failing = traced(new http.ServerResponse(request()), ((log.length = 0), log));
		const target = sink();
		target.on("error", (error) => log.push(error.message));
		failing.assignSocket(target);
		failing.destroy(new Error("stopped"));
		await later();
		console.log(failing.destroyed, target.destroyed, failing.errored.message, log.join());
	},
	async oldVersion() {
		const response = new http.ServerResponse(request({ httpVersionMinor: 0 }));
		const socket = sink();
		response.assignSocket(socket);
		response.write("one");
		response.end("two");
		await later();
		console.log(response.shouldKeepAlive, plain(socket.bytes));
	},
	async refusals() {
		const response = new http.ServerResponse(request());
		const other = new http.ServerResponse(request());
		const socket = sink();
		response.assignSocket(socket);
		console.log(refusal(() => other.assignSocket(socket)));
		console.log(
			refusal(() => other.detachSocket(socket))
				.split(" ")
				.slice(0, 2)
				.join(" "),
		);
		for (const chunk of [null, undefined, 5])
			console.log(refusal(() => response.write(chunk)));
		console.log(refusal(() => response.addTrailers({ "a b": "1" })));
		console.log(refusal(() => response.addTrailers({ a: "1\n" })));
		console.log(
			refusal(() => response.writeHead(200, { Trailer: "a", "Content-Length": 1 })),
		);
	},
	async upgraded() {
		const server = http.createServer();
		server.on("upgrade", (incoming, socket) => {
			const response = new http.ServerResponse(incoming);
			response.assignSocket(socket);
			response.setHeader("Connection", "close");
			response.on("finish", () => socket.end());
			response.writeHead(426, { Upgrade: "lines" });
			response.end("upgrade required");
		});
		await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
		const response = await new Promise((done) =>
			http
				.get(
					{
						port: server.address().port,
						host: "127.0.0.1",
						headers: { Connection: "Upgrade", Upgrade: "lines" },
					},
					done,
				)
				.on("error", done),
		);
		let body = "";
		for await (const chunk of response) body += chunk;
		console.log(response.statusCode, response.headers["transfer-encoding"], body);
		server.close();
	},
	async requestTrailers() {
		let bytes = "";
		const server = net.createServer((socket) => {
			socket.on("data", (chunk) => {
				bytes += chunk;
				if (bytes.endsWith("\r\n\r\n") && bytes.includes("\r\n0\r\n"))
					socket.end(
						"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok",
					);
			});
		});
		await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
		const outgoing = http.request({
			port: server.address().port,
			host: "127.0.0.1",
			method: "POST",
			headers: { Trailer: "X-Sum" },
		});
		const answered = new Promise((done) => outgoing.on("response", done));
		outgoing.write("one ");
		outgoing.addTrailers({ "X-Sum": "12" });
		outgoing.end("two");
		let text = "";
		for await (const chunk of await answered) text += chunk;
		console.log(bytes.slice(bytes.indexOf("\r\n\r\n")), text);
		server.close();
	},
};

(async () => {
	for (const [name, run] of Object.entries(scenarios)) {
		console.log(`# ${name}`);
		await run();
	}
})();
