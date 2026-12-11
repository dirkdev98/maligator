// WritableStream's erroring state: an abort or error waits for the in-flight write or
// close, and the stream errors only once that settles.
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function describe(value) {
	if (value instanceof Error) return `${value.name}: ${value.message}`;
	return String(value);
}

function track(log, label, promise, format = describe) {
	promise.then(
		(value) => log.push(`${label} fulfilled ${format(value)}`),
		(error) => log.push(`${label} rejected ${format(error)}`),
	);
}

// Engines word the invalid-size RangeError differently.
const errorName = (value) => (value instanceof Error ? value.name : String(value));

async function abortWaitsForInFlightWrite() {
	const log = [];
	const write = deferred();
	const stream = new WritableStream({
		write(chunk) {
			log.push(`sink write ${chunk}`);
			return write.promise;
		},
		abort(reason) {
			log.push(`sink abort ${describe(reason)}`);
		},
	});
	const writer = stream.getWriter();
	await turn();
	track(log, "write a", writer.write("a"));
	track(log, "write b", writer.write("b"));
	track(log, "abort", writer.abort(new Error("stop")));
	log.push(`desiredSize ${writer.desiredSize}`);
	track(log, "ready", writer.ready);
	track(log, "closed", writer.closed);
	track(log, "write c", writer.write("c"));
	track(log, "abort again", writer.abort(new Error("again")));
	await turn();
	log.push("settling write");
	write.resolve();
	await turn();
	console.log("abort waits for an in-flight write:", log);
}

async function abortDuringInFlightClose() {
	const log = [];
	const close = deferred();
	const stream = new WritableStream({
		close() {
			log.push("sink close");
			return close.promise;
		},
		abort() {
			log.push("sink abort");
		},
	});
	const writer = stream.getWriter();
	await turn();
	track(log, "close", writer.close());
	track(log, "abort", writer.abort(new Error("late")));
	track(log, "closed", writer.closed);
	await turn();
	close.resolve();
	await turn();
	log.push(`desiredSize ${writer.desiredSize}`);
	console.log("abort during an in-flight close:", log);
}

async function failedCloseRejectsPendingAbort() {
	const log = [];
	const close = deferred();
	const stream = new WritableStream({
		close() {
			return close.promise;
		},
		abort() {
			log.push("sink abort");
		},
	});
	const writer = stream.getWriter();
	await turn();
	track(log, "close", writer.close());
	track(log, "abort", writer.abort(new Error("reason")));
	await turn();
	close.reject(new Error("close failed"));
	await turn();
	track(log, "closed", writer.closed);
	await turn();
	console.log("a failed close rejects the pending abort:", log);
}

async function controllerErrorDuringWrite() {
	const log = [];
	const write = deferred();
	let controller;
	const stream = new WritableStream({
		start(c) {
			controller = c;
		},
		write() {
			return write.promise;
		},
		abort() {
			log.push("sink abort");
		},
	});
	const writer = stream.getWriter();
	await turn();
	track(log, "write", writer.write("a"));
	track(log, "queued write", writer.write("b"));
	controller.error(new Error("broken"));
	controller.error(new Error("ignored"));
	log.push(`desiredSize ${writer.desiredSize}`);
	track(log, "ready", writer.ready);
	track(log, "closed", writer.closed);
	track(log, "close", writer.close());
	track(log, "abort", writer.abort(new Error("abort reason")));
	await turn();
	log.push("settling write");
	write.resolve();
	await turn();
	console.log("controller.error() during a write:", log);
}

async function abortBeforeStart() {
	const log = [];
	const start = deferred();
	const stream = new WritableStream({
		start() {
			return start.promise;
		},
		write() {
			log.push("sink write");
		},
		abort(reason) {
			log.push(`sink abort ${describe(reason)}`);
			throw new Error("abort failed");
		},
	});
	const writer = stream.getWriter();
	track(log, "write", writer.write("a"));
	track(log, "abort", writer.abort(new Error("early")));
	track(log, "closed", writer.closed);
	await turn();
	log.push("starting");
	start.resolve();
	await turn();
	console.log("abort before start:", log);
}

async function abortSignal() {
	const log = [];
	const write = deferred();
	let controller;
	const stream = new WritableStream({
		start(c) {
			controller = c;
		},
		write(chunk, c) {
			c.signal.addEventListener("abort", () => {
				log.push(`abort event ${describe(c.signal.reason)}`);
				log.push(`desiredSize in listener ${writer.desiredSize}`);
			});
			return write.promise;
		},
	});
	const writer = stream.getWriter();
	await turn();
	log.push(
		`signal ${controller.signal instanceof AbortSignal} ${controller.signal.aborted}`,
	);
	log.push(`same signal ${controller.signal === controller.signal}`);
	writer.write("a");
	const reason = new Error("signal reason");
	track(log, "abort", writer.abort(reason));
	log.push(`aborted ${controller.signal.aborted} ${controller.signal.reason === reason}`);
	write.resolve();
	await turn();

	const unread = new WritableStream({
		start(c) {
			controller = c;
		},
	});
	await unread.abort();
	log.push(
		`default reason ${controller.signal.aborted} ${controller.signal.reason.name}`,
	);
	console.log("controller.signal:", log);
}

async function invalidChunkSize() {
	const log = [];
	const stream = new WritableStream(
		{
			write(chunk) {
				log.push(`sink write ${chunk}`);
			},
		},
		{
			highWaterMark: 4,
			size(chunk) {
				return chunk === "bad" ? Number.NaN : 1;
			},
		},
	);
	const writer = stream.getWriter();
	await turn();
	track(log, "write ok", writer.write("ok"));
	track(log, "write bad", writer.write("bad"), errorName);
	track(log, "closed", writer.closed, errorName);
	await turn();
	console.log("an invalid chunk size:", log);
}

async function readyAfterClose() {
	const log = [];
	const stream = new WritableStream({}, { highWaterMark: 0 });
	const writer = stream.getWriter();
	track(log, "ready before close", writer.ready);
	await turn();
	track(log, "close", writer.close());
	track(log, "ready after close", writer.ready);
	await turn();
	console.log("close resolves a pending ready:", log);
}

async function transformCancelThenError() {
	const log = [];
	let controller;
	const stream = new TransformStream({
		start(c) {
			controller = c;
		},
		cancel(reason) {
			log.push(`transformer cancel ${describe(reason)}`);
		},
	});
	track(log, "cancel", stream.readable.cancel(new Error("cancelled")));
	controller.error(new Error("errored"));
	const writer = stream.writable.getWriter();
	track(log, "closed", writer.closed);
	await turn();
	console.log("TransformStream readable.cancel() then error():", log);
}

async function transformTerminateInFlush() {
	const log = [];
	const stream = new TransformStream({
		flush(controller) {
			log.push("flush");
			controller.terminate();
		},
	});
	const writer = stream.writable.getWriter();
	track(log, "close", writer.close());
	track(
		log,
		"read",
		stream.readable
			.getReader()
			.read()
			.then((result) => result.done),
	);
	await turn();
	console.log("TransformStream terminate() in flush():", log);
}

async function pipeIntoErroringDestination() {
	const log = [];
	const write = deferred();
	let destination;
	const source = new ReadableStream({
		pull(controller) {
			controller.enqueue("chunk");
		},
		cancel(reason) {
			log.push(`source cancel ${describe(reason)}`);
		},
	});
	const sink = new WritableStream({
		start(c) {
			destination = c;
		},
		write(chunk) {
			log.push(`sink write ${chunk}`);
			return write.promise;
		},
	});
	track(log, "pipe", source.pipeTo(sink));
	await turn();
	destination.error(new Error("destination failed"));
	await turn();
	log.push("settling write");
	write.resolve();
	await turn();
	console.log("pipeTo into an erroring destination:", log);
}

await abortWaitsForInFlightWrite();
await abortDuringInFlightClose();
await failedCloseRejectsPendingAbort();
await controllerErrorDuringWrite();
await abortBeforeStart();
await abortSignal();
await invalidChunkSize();
await readyAfterClose();
await transformCancelThenError();
await transformTerminateInFlush();
await pipeIntoErroringDestination();
