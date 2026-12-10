import { Worker, receiveMessageOnPort } from "node:worker_threads";
import { MessageChannel as RawChannel } from "maligator:workers";

const failures = [];
function check(value, message) {
	if (!value) failures.push(message);
}

function thrown(callback) {
	try {
		callback();
	} catch (error) {
		return error;
	}
	return undefined;
}

function isDataCloneError(error) {
	return error instanceof DOMException && error.name === "DataCloneError";
}

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function nextMessage(worker) {
	return new Promise((resolve) => worker.once("message", resolve));
}

function request(worker, message, transfer) {
	const reply = nextMessage(worker);
	worker.postMessage(message, transfer);
	return reply;
}

async function readAll(stream) {
	const chunks = [];
	for await (const chunk of stream) chunks.push(chunk);
	return chunks;
}

function settled() {
	let resolve;
	const promise = new Promise((done) => (resolve = done));
	return { promise, resolve };
}

const consumer = new Worker(new URL("./consumer.mjs", import.meta.url));
const producer = new Worker(new URL("./producer.mjs", import.meta.url));

async function readableToWorker() {
	let sent = 0;
	const source = new ReadableStream({
		pull(controller) {
			if (sent === 64) controller.close();
			else controller.enqueue(new Uint8Array(1024).fill(++sent));
		},
	});
	const reply = request(consumer, { kind: "sum", stream: source }, [source]);
	check(source.locked, "a transferred readable stays locked on the sender");
	const { bytes, checksum } = await reply;
	check(bytes === 64 * 1024, `readable delivered ${bytes} bytes`);
	check(
		checksum === (64 * 65) / 2,
		`readable delivered chunks out of order: ${checksum}`,
	);
}

async function readableFromWorker() {
	const stream = await request(producer, "readable");
	check(stream instanceof ReadableStream && !stream.locked, "received readable identity");
	const chunks = JSON.stringify(await readAll(stream));
	check(chunks === '["a",{"n":1}]', `readable from worker delivered ${chunks}`);
}

async function writableToWorker() {
	const written = [];
	const closed = settled();
	const sink = new WritableStream({
		write(chunk) {
			written.push(chunk);
		},
		close() {
			closed.resolve();
		},
	});
	const reply = request(consumer, { kind: "write", stream: sink }, [sink]);
	check(sink.locked, "a transferred writable stays locked on the sender");
	await reply;
	await closed.promise;
	const chunks = JSON.stringify(written);
	check(chunks === '["x",{"a":1}]', `writable to worker received ${chunks}`);
}

async function writableFromWorker() {
	const stream = await request(producer, "writable");
	const written = nextMessage(producer);
	const writer = stream.getWriter();
	await writer.write(1);
	await writer.write("two");
	await writer.close();
	const chunks = JSON.stringify(await written);
	check(chunks === '[1,"two"]', `writable from worker received ${chunks}`);
}

async function transformToWorker() {
	const transform = new TransformStream({
		transform(chunk, controller) {
			controller.enqueue(chunk.toUpperCase());
		},
	});
	const reply = request(consumer, { kind: "transform", stream: transform }, [transform]);
	check(
		transform.readable.locked && transform.writable.locked,
		"a transferred transform locks both sides on the sender",
	);
	const chunks = JSON.stringify(await reply);
	check(chunks === '["HI","THERE"]', `transform in worker produced ${chunks}`);
}

async function cancelReachesSource() {
	const cancelled = settled();
	const source = new ReadableStream({
		pull(controller) {
			controller.enqueue(1);
		},
		cancel(reason) {
			cancelled.resolve(reason);
		},
	});
	await request(consumer, { kind: "cancel", stream: source }, [source]);
	const reason = await cancelled.promise;
	check(reason === "bye", `cancel reason ${reason}`);
}

async function errorReachesReader() {
	const source = new ReadableStream({
		start(controller) {
			controller.error(new TypeError("boom"));
		},
	});
	const error = await request(consumer, { kind: "fail", stream: source }, [source]);
	check(
		error.isTypeError && error.message === "boom",
		`source error arrived as ${error.name}: ${error.message}`,
	);
}

async function abortReachesSink() {
	const aborted = settled();
	const sink = new WritableStream({
		abort(reason) {
			aborted.resolve(reason);
		},
	});
	await request(consumer, { kind: "abort", stream: sink }, [sink]);
	const reason = await aborted.promise;
	check(reason === "why", `abort reason ${reason}`);
}

async function uncloneableChunkErrorsBothEnds() {
	const cancelled = settled();
	const source = new ReadableStream({
		start(controller) {
			controller.enqueue(() => 1);
		},
		cancel(reason) {
			cancelled.resolve(reason);
		},
	});
	const error = await request(consumer, { kind: "fail", stream: source }, [source]);
	check(
		error.isDOMException && error.name === "DataCloneError",
		`uncloneable chunk reached the reader as ${error.name}`,
	);
	check(
		isDataCloneError(await cancelled.promise),
		"uncloneable chunk cancels the source",
	);
}

async function sourceIsNotPulledAhead() {
	let pulls = 0;
	const source = new ReadableStream({
		pull(controller) {
			controller.enqueue(++pulls);
		},
	});
	await request(consumer, { kind: "hold", stream: source }, [source]);
	await tick(50);
	check(pulls <= 3, `an unread transferred readable pulled ${pulls} chunks`);
	await request(consumer, { kind: "go" });
	await tick(50);
	check(pulls >= 5 && pulls <= 8, `five reads pulled ${pulls} chunks`);
}

async function streamReturnsFromWorker() {
	const source = new ReadableStream({
		start(controller) {
			controller.enqueue("round");
			controller.enqueue("trip");
			controller.close();
		},
	});
	const { stream } = await request(consumer, { kind: "return", stream: source }, [
		source,
	]);
	const chunks = JSON.stringify(await readAll(stream));
	check(chunks === '["round","trip"]', `round-tripped readable delivered ${chunks}`);
}

function lockedStreamsRefuseTransfer() {
	const readable = new ReadableStream();
	readable.getReader();
	check(
		isDataCloneError(thrown(() => consumer.postMessage(readable, [readable]))),
		"a locked readable posts",
	);
	const writable = new WritableStream();
	writable.getWriter();
	check(
		isDataCloneError(thrown(() => structuredClone(writable, { transfer: [writable] }))),
		"a locked writable clones",
	);
	const transform = new TransformStream();
	transform.readable.getReader();
	check(
		isDataCloneError(thrown(() => structuredClone(transform, { transfer: [transform] }))),
		"a transform with a locked readable clones",
	);
	check(
		isDataCloneError(thrown(() => structuredClone(new ReadableStream()))),
		"a stream clones without a transfer list",
	);
}

async function structuredCloneTransfers() {
	const source = new ReadableStream({
		start(controller) {
			controller.enqueue("same");
			controller.enqueue("realm");
			controller.close();
		},
	});
	const clone = structuredClone(source, { transfer: [source] });
	check(source.locked && !clone.locked, "structuredClone moves the stream");
	const chunks = JSON.stringify(await readAll(clone));
	check(chunks === '["same","realm"]', `structuredClone stream delivered ${chunks}`);
}

async function rawChannelTransfers() {
	const { port1, port2 } = new RawChannel();
	const source = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array([7, 8, 9]));
			controller.close();
		},
	});
	port1.postMessage(source, [source]);
	const received = receiveMessageOnPort(port2).message;
	const [chunk] = await readAll(received);
	check(
		chunk instanceof Uint8Array && chunk.join() === "7,8,9",
		"raw channel stream chunk",
	);
	port1.close();
}

await readableToWorker();
await readableFromWorker();
await writableToWorker();
await writableFromWorker();
await transformToWorker();
await cancelReachesSource();
await errorReachesReader();
await abortReachesSink();
await uncloneableChunkErrorsBothEnds();
await sourceIsNotPulledAhead();
await streamReturnsFromWorker();
lockedStreamsRefuseTransfer();
await structuredCloneTransfers();
await rawChannelTransfers();
await consumer.terminate();
await producer.terminate();

if (failures.length > 0) {
	console.log(failures.join("\n"));
	process.exitCode = 1;
} else {
	console.log("web-stream-transfer PASS");
}
