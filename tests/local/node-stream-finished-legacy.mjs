import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get, IncomingMessage, request, ServerResponse } from "node:http";
import { connect, createServer as createNetServer, Socket } from "node:net";
import { Duplex, finished, Readable, Stream, Writable } from "node:stream";

const selection = process.env.MAL_TEST_FINISHED_CASE;

function monitor(stream, options = {}) {
	let cleanup;
	const promise = new Promise((resolve, reject) => {
		cleanup = finished(stream, options, function (error) {
			assert.equal(this, stream);
			cleanup();
			if (error) reject(error);
			else resolve();
		});
	});
	return promise;
}

function legacyWritable() {
	const stream = new Stream();
	stream.writable = true;
	stream.write = () => true;
	return stream;
}

const immediate = () => new Promise((resolve) => setImmediate(resolve));
const destroyError = new Error("fictional stream failure");

function destroyAndObserve(stream, events, error) {
	stream.destroy(error);
	events.push("returned");
	stream.on("error", (cause) =>
		events.push(cause === destroyError ? "error" : cause.code),
	);
	stream.on("close", () => events.push("close"));
	stream.destroy(new Error("ignored second destroy"));
	process.nextTick(() => events.push("nextTick"));
}

async function observeStreamDestroy() {
	for (const StreamClass of [Readable, Writable, Duplex]) {
		for (const mode of ["default", "no close", "async destroy"]) {
			for (const error of [undefined, destroyError]) {
				const events = [];
				const options = {
					emitClose: mode !== "no close",
					read() {},
					write(chunk, encoding, callback) {
						callback();
					},
				};
				if (mode === "async destroy") {
					options.destroy = (cause, callback) => {
						events.push("_destroy");
						setImmediate(() => {
							callback(cause);
							callback(new Error("ignored second callback"));
							events.push("callback returned");
						});
					};
				}
				const stream = new StreamClass(options);
				destroyAndObserve(stream, events, error);
				await immediate();
				console.log(StreamClass.name, mode, Boolean(error), events.join(","));
			}
		}
	}
	const stream = new Readable({
		read() {},
		destroy(error, callback) {
			setImmediate(() => callback(error));
		},
	});
	stream.destroy(destroyError);
	await assert.rejects(monitor(stream), (error) => error === destroyError);
}

async function observeReadableRemoval() {
	for (const removal of ["removeListener", "off", "removeAllListeners", "once"]) {
		const events = [];
		const stream = new Readable({ objectMode: true, read() {} });
		const onReadable = () => events.push("readable");
		if (removal === "once") stream.once("readable", onReadable);
		else stream.on("readable", onReadable);
		stream.on("data", (chunk) => events.push(chunk));
		stream.push("buffered data");
		if (removal !== "once") stream[removal]("readable", onReadable);
		events.push("returned");
		await immediate();
		console.log(removal, events.join(","));
	}
}

async function observeSocketDestroy() {
	const server = createNetServer((socket) => socket.on("error", () => {}));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		for (const error of [undefined, destroyError]) {
			const detachedEvents = [];
			destroyAndObserve(new Socket({ emitClose: false }), detachedEvents, error);
			await immediate();
			console.log("detached socket", Boolean(error), detachedEvents.join(","));

			const events = [];
			const socket = connect(server.address().port, "127.0.0.1");
			await once(socket, "connect");
			const closed = new Promise((resolve) => socket.on("close", resolve));
			destroyAndObserve(socket, events, error);
			await closed;
			console.log("connected socket", Boolean(error), events.join(","));
		}
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

async function observeHttpDestroy() {
	let subject;
	let reason;
	let events;
	let closed;
	function observe(message) {
		message.on("aborted", () => events.push("aborted"));
		closed = new Promise((resolve) => message.on("close", resolve));
		destroyAndObserve(message, events, reason);
	}
	const server = createServer((incoming, outgoing) => {
		if (subject === "server request") observe(incoming);
		else if (subject === "server response") observe(outgoing);
		else outgoing.write("partial response");
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${server.address().port}/`;
	try {
		for (const name of [
			"client request",
			"client response",
			"server request",
			"server response",
		]) {
			subject = name;
			for (const error of [undefined, destroyError]) {
				reason = error;
				events = [];
				closed = undefined;
				const client = request(url, { method: "POST" }, (response) => {
					if (subject === "client response") observe(response);
				});
				const clientClosed = new Promise((resolve) => client.on("close", resolve));
				if (subject === "client request") observe(client);
				else {
					client.on("error", () => {});
					if (subject === "server request") client.write("partial request");
					else client.end();
				}
				await clientClosed;
				await closed;
				console.log(subject, Boolean(error), events.join(","));
			}
		}
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
	for (const [name, create] of [
		[
			"detached response",
			() =>
				new ServerResponse({ method: "GET", httpVersionMajor: 1, httpVersionMinor: 1 }),
		],
		["detached request", () => new IncomingMessage(null)],
	]) {
		for (const error of [undefined, destroyError]) {
			reason = error;
			events = [];
			observe(create());
			await immediate();
			console.log(name, Boolean(error), events.join(","));
		}
	}
}

if (selection === "legacy") {
	for (const event of ["finish", "end", "close"]) {
		const stream = legacyWritable();
		const done = monitor(stream, { readable: false });
		stream.writable = false;
		stream.emit(event);
		await done;
		for (const name of ["finish", "end", "close", "error"])
			assert.equal(stream.listenerCount(name), 0);
	}
	const ended = legacyWritable();
	ended.writable = false;
	await monitor(ended, { readable: false });
	const readable = new Stream();
	readable.readable = true;
	readable.pipe = (destination) => destination;
	const done = monitor(readable);
	readable.readable = false;
	readable.emit("end");
	await done;
} else if (selection === "errors") {
	const premature = legacyWritable();
	const failed = monitor(premature);
	premature.emit("close");
	await assert.rejects(failed, { code: "ERR_STREAM_PREMATURE_CLOSE" });
	const broken = legacyWritable();
	const error = new Error("write failed");
	const errored = monitor(broken);
	broken.emit("error", error);
	await assert.rejects(errored, (caught) => caught === error);
	const modern = new Writable({
		write(chunk, encoding, callback) {
			callback();
		},
	});
	const modernDone = monitor(modern);
	modern.emit("close");
	await assert.rejects(modernDone, { code: "ERR_STREAM_PREMATURE_CLOSE" });
} else if (selection === "http") {
	let completed;
	const server = createServer((request, response) => {
		assert.equal(response.writable, true);
		completed = monitor(response);
		response.end("stream body");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const request = get(`http://127.0.0.1:${server.address().port}/`);
		const [response] = await once(request, "response");
		const chunks = [];
		for await (const chunk of response) chunks.push(chunk);
		assert.equal(Buffer.concat(chunks).toString(), "stream body");
		await completed;
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
} else if (selection === "destroy") {
	await observeStreamDestroy();
	await observeReadableRemoval();
	await observeSocketDestroy();
	await observeHttpDestroy();
} else {
	throw new Error(`Unknown case: ${selection}`);
}
console.log("LEGACY FINISHED PASS");
