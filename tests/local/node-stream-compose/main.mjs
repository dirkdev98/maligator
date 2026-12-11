import { compose, PassThrough, Readable, Transform, Writable } from "node:stream";

function upper() {
	return new Transform({
		transform(chunk, encoding, callback) {
			callback(null, String(chunk).toUpperCase());
		},
	});
}

function suffix(text) {
	return new Transform({
		transform(chunk, encoding, callback) {
			callback(null, `${chunk}${text}`);
		},
	});
}

async function collect(stream) {
	const chunks = [];
	for await (const chunk of stream) chunks.push(String(chunk));
	return chunks.join("|");
}

const composed = compose(upper(), suffix("!"));
console.log(
	composed.readable,
	composed.writable,
	typeof composed.write,
	typeof composed.pipe,
);
const output = collect(composed);
composed.write("a");
composed.write("b");
composed.end("c");
console.log(await output);

const objectStage = new Transform({
	objectMode: true,
	transform(chunk, encoding, callback) {
		callback(null, { value: chunk.value * 2 });
	},
});
const objects = compose(new PassThrough({ objectMode: true }), objectStage);
console.log(objects.writableObjectMode, objects.readableObjectMode);
const doubled = [];
objects.on("data", (chunk) => doubled.push(chunk.value));
await new Promise((resolve) => {
	objects.on("end", resolve);
	objects.write({ value: 1 });
	objects.end({ value: 2 });
});
console.log(doubled.join(","));

const failing = new Transform({
	transform(chunk, encoding, callback) {
		callback(new Error("stage failed"));
	},
});
const broken = compose(new PassThrough(), failing);
const brokenError = await new Promise((resolve) => {
	broken.on("error", resolve);
	broken.resume();
	broken.write("x");
});
console.log(brokenError.message, broken.destroyed);

const inner = new PassThrough();
const outer = compose(new PassThrough(), inner);
const destroyed = await new Promise((resolve) => {
	outer.on("error", (error) => resolve(error));
	outer.on("close", () => resolve("closed"));
	outer.destroy(new Error("outer destroyed"));
});
console.log(destroyed.message ?? destroyed, inner.destroyed);

const sink = [];
const writableTail = compose(
	upper(),
	new Writable({
		write(chunk, encoding, callback) {
			sink.push(String(chunk));
			callback();
		},
	}),
);
console.log(writableTail.readable, writableTail.writable);
await new Promise((resolve) => {
	writableTail.on("finish", resolve);
	writableTail.end("tail");
});
console.log(sink.join(","));

const source = compose(Readable.from(["r1", "r2"], { objectMode: false }), upper());
console.log(source.writable, await collect(source));

const duplex = new PassThrough();
console.log(compose(duplex) === duplex);
for (const args of [
	[],
	[new Writable({ write() {} }), upper()],
	[upper(), new Readable({ read() {} })],
]) {
	try {
		compose(...args);
		console.log("composed");
	} catch (error) {
		console.log(error.name, error.code, error.message.split(". Received")[0]);
	}
}
const { Duplex } = await import("node:stream");
const halves = new Duplex({ readable: false, writable: false });
console.log(
	halves.readable,
	halves.writable,
	halves.readableEnded,
	halves.writableEnded,
	halves.writableFinished,
);
const modes = new Duplex({ readableObjectMode: true });
console.log(modes.readableObjectMode, modes.writableObjectMode);
function webSource(chunk) {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(chunk);
			controller.close();
		},
	});
}

const token = { id: "object" };
const webHead = webSource(token);
const readableOnly = compose(webHead, new PassThrough({ objectMode: true }));
const collected = [];
for await (const chunk of readableOnly) collected.push(chunk === token);
console.log("web source", readableOnly.writable, collected.join(","), webHead.locked);

function webSink(chunks) {
	return new WritableStream({
		write(chunk) {
			chunks.push(chunk);
		},
		close() {
			chunks.push("closed");
		},
	});
}

const written = [];
const writableOnly = compose(new PassThrough({ objectMode: true }), webSink(written));
const finished = new Promise((resolve, reject) => {
	writableOnly.on("finish", resolve);
	writableOnly.on("error", reject);
});
writableOnly.end(token);
await finished;
console.log("web sink", writableOnly.readable, written[0] === token, written[1]);

const transferred = [];
const input = webSource(token);
const destination = webSink(transferred);
const joined = compose(input, destination);
console.log(
	"web pair",
	joined.readable,
	joined.writable,
	input.locked,
	destination.locked,
);
await new Promise((resolve, reject) => {
	joined.on("close", resolve);
	joined.on("error", reject);
});
console.log(
	"web transfer",
	transferred[0] === token,
	transferred[1],
	input.locked,
	destination.locked,
);

const duplexWeb = compose(new TransformStream(), new TransformStream());
const duplexOutput = collect(duplexWeb);
duplexWeb.end("bytes");
console.log("web transforms", await duplexOutput);

// Aborted with a write in flight, so it stays erroring until that write settles.
const erroring = new WritableStream({ write: () => new Promise(() => {}) });
const erroringWriter = erroring.getWriter();
erroringWriter.write("pending").catch(() => {});
erroringWriter.abort(new Error("aborted")).catch(() => {});
erroringWriter.releaseLock();

for (const stages of [
	[new WritableStream(), new PassThrough()],
	[erroring, new PassThrough()],
	[new PassThrough(), webSource("x")],
	[webSource("x"), new WritableStream(), new PassThrough()],
	[webSource("x"), new ReadableStream(), new WritableStream()],
]) {
	try {
		compose(...stages);
		console.log("unexpected compose");
	} catch (error) {
		console.log("invalid web", error.name, error.code, error.message, stages[0].locked);
	}
}

const endpointError = new Error("endpoint failed");
function failingTransform() {
	return new TransformStream({
		transform() {
			throw endpointError;
		},
	});
}

const failedSource = new ReadableStream({
	start(controller) {
		controller.error(endpointError);
	},
});
const failedSink = new WritableStream({
	write() {
		throw endpointError;
	},
});
for (const [failedEnd, head, tail] of [
	["source", failedSource, new PassThrough()],
	["sink", new PassThrough(), failedSink],
	["head transform", failingTransform(), new PassThrough()],
	["tail transform", new PassThrough(), failingTransform()],
]) {
	const failed = compose(head, tail);
	const reason = new Promise((resolve) => failed.on("error", resolve));
	failed.resume();
	if (failed.writable) failed.end("chunk");
	console.log(failedEnd, (await reason) === endpointError, failed.destroyed);
}
