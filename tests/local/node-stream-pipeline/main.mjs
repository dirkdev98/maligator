import {
	compose,
	Duplex,
	PassThrough,
	Readable,
	Transform,
	Writable,
	pipeline,
} from "node:stream";
import { pipeline as pipelinePromise } from "node:stream/promises";

function collector(sink) {
	return new Writable({
		objectMode: true,
		write(chunk, encoding, callback) {
			sink.push(String(chunk));
			callback();
		},
	});
}

const generated = [];
await new Promise((resolve) =>
	pipeline(
		async function* () {
			yield "a";
			yield "b";
		},
		async function* (source) {
			for await (const chunk of source) yield String(chunk).toUpperCase();
		},
		collector(generated),
		(error, value) => {
			console.log("generator source", error, value, generated.join(","));
			resolve();
		},
	),
);

const fromArray = [];
await pipelinePromise(["x", "y", "z"], collector(fromArray));
console.log("array source", fromArray.join(","));

const fromStream = [];
await pipelinePromise(
	Readable.from(["1", "2", "3"]),
	async function* (source) {
		for await (const chunk of source) yield `${chunk}!`;
	},
	new PassThrough({ objectMode: true }),
	collector(fromStream),
);
console.log("stream source", fromStream.join(","));

const consumed = await pipelinePromise(
	Readable.from(["p", "q"]),
	async function (source) {
		let text = "";
		for await (const chunk of source) text += chunk;
		return text.toUpperCase();
	},
);
console.log("consumer value", consumed);

const callbackValue = await new Promise((resolve) =>
	pipeline(
		["m", "n"],
		async (source) => {
			const parts = [];
			for await (const chunk of source) parts.push(chunk);
			return parts.join("+");
		},
		(error, value) => resolve([error, value]),
	),
);
console.log("callback value", JSON.stringify(callbackValue));

const failure = await pipelinePromise(async function* () {
	yield "ok";
	throw new Error("source failed");
}, collector([])).catch((error) => error.message);
console.log("source error", failure);

const consumerFailure = await pipelinePromise(["1"], async () => {
	throw new Error("consumer failed");
}).catch((error) => error.message);
console.log("consumer error", consumerFailure);

try {
	pipeline(
		() => 5,
		collector([]),
		() => {},
	);
} catch (error) {
	console.log(error.name, error.code, error.message);
}

const controller = new AbortController();
const aborted = pipelinePromise(
	async function* (options) {
		yield "first";
		await new Promise((resolve) => setTimeout(resolve, 50));
		yield "late";
	},
	collector([]),
	{ signal: controller.signal },
).catch((error) => [error.name, error.code]);
setTimeout(() => controller.abort(), 5);
console.log("aborted", JSON.stringify(await aborted));

const unended = new PassThrough({ objectMode: true });
await pipelinePromise(["keep"], unended, { end: false });
console.log("end false", unended.writableEnded, String(unended.read()));

const nodeUnended = new PassThrough({ objectMode: true });
await pipelinePromise(Readable.from(["keep-node"]), nodeUnended, { end: false });
console.log("node end false", nodeUnended.writableEnded, String(nodeUnended.read()));
nodeUnended.end();

const shared = new PassThrough({ objectMode: true });
const sharedChunks = [];
shared.on("data", (chunk) => sharedChunks.push(String(chunk)));
await Promise.all([
	pipelinePromise(Readable.from(["foo"]), shared, { end: false }),
	pipelinePromise(Readable.from(["bar", "baz"]), shared, { end: false }),
]);
console.log("shared destination", shared.writableEnded, sharedChunks.join(","));
shared.end();

const fanout = Readable.from(["both"]);
const automaticChunks = [];
const retainedChunks = [];
const automatic = collector(automaticChunks);
const retained = collector(retainedChunks);
fanout.pipe(automatic);
fanout.pipe(retained, { end: false });
await new Promise((resolve) => fanout.on("end", resolve));
console.log(
	"mixed end policy",
	automatic.writableEnded,
	retained.writableEnded,
	automaticChunks.join(","),
	retainedChunks.join(","),
);
retained.end();

const detachable = new PassThrough({ objectMode: true });
const removedChunks = [];
const remainingChunks = [];
const removed = collector(removedChunks);
const remaining = collector(remainingChunks);
detachable.pipe(removed, { end: false });
detachable.pipe(remaining, { end: false });
detachable.unpipe(removed);
detachable.end("remaining");
await new Promise((resolve) => detachable.on("end", resolve));
console.log(
	"unpipe retains end policy",
	remaining.writableEnded,
	removedChunks.join(","),
	remainingChunks.join(","),
);
removed.end();
remaining.end();

const webOut = [];
await pipelinePromise(
	new ReadableStream({
		start(controller) {
			controller.enqueue("w1");
			controller.enqueue("w2");
			controller.close();
		},
	}),
	new WritableStream({
		write(chunk) {
			webOut.push(chunk);
		},
	}),
);
console.log("web stages", webOut.join(","));
const nodeToWeb = [];
let webSinkClosed = false;
await pipelinePromise(
	Readable.from(["n1", "n2"]),
	new WritableStream({
		write(chunk) {
			nodeToWeb.push(String(chunk));
		},
		close() {
			webSinkClosed = true;
		},
	}),
);
console.log("node to web", nodeToWeb.join(","), webSinkClosed);
const webToNode = [];
await pipelinePromise(
	new ReadableStream({
		start(controller) {
			controller.enqueue("x1");
			controller.close();
		},
	}),
	new Transform({
		objectMode: true,
		transform(chunk, encoding, callback) {
			callback(null, String(chunk).toUpperCase());
		},
	}),
	collector(webToNode),
);
console.log("web to node", webToNode.join(","));

function webUpper() {
	return new TransformStream({
		transform(chunk, controller) {
			controller.enqueue(String(chunk).toUpperCase());
		},
	});
}

const transformed = [];
await new Promise((resolve, reject) => {
	pipeline(Readable.from(["one", "two"]), webUpper(), collector(transformed), (error) => {
		if (error) reject(error);
		else resolve();
	});
});
console.log("web transform callback", transformed.join(","));

const keptOpen = [];
await pipelinePromise(
	Readable.from(["keep"]),
	webUpper(),
	new WritableStream({
		write(chunk) {
			keptOpen.push(chunk);
		},
		close() {
			keptOpen.push("closed");
		},
	}),
	{ end: false },
);
console.log("web end false", keptOpen.join(","));

const transformError = new Error("transform failed");
const errorSource = new PassThrough({ objectMode: true });
const errorSink = collector([]);
const rejected = pipelinePromise(
	errorSource,
	new TransformStream({
		transform() {
			throw transformError;
		},
	}),
	errorSink,
).catch((error) => error === transformError);
errorSource.write("bad");
console.log(
	"web transform error",
	await rejected,
	errorSource.destroyed,
	errorSink.destroyed,
);

const webAbortController = new AbortController();
const abortReason = new Error("stop after the first chunk");
const abortSource = new PassThrough({ objectMode: true });
const abortChunks = [];
const abortSink = new Writable({
	objectMode: true,
	write(chunk, encoding, callback) {
		abortChunks.push(String(chunk));
		callback();
		webAbortController.abort(abortReason);
	},
});
const webAborted = pipelinePromise(abortSource, webUpper(), abortSink, {
	signal: webAbortController.signal,
}).catch((error) => [error.name, error.code, error.cause === abortReason]);
abortSource.write("first");
console.log(
	"web transform abort",
	JSON.stringify(await webAborted),
	abortChunks.join(","),
	abortSource.destroyed,
	abortSink.destroyed,
);

const composed = [];
await new Promise((resolve, reject) => {
	const stream = compose(Readable.from(["compose"]), webUpper(), collector(composed));
	stream.on("error", reject);
	stream.on("close", resolve);
});
console.log("compose web transform", composed.join(","));

const duplexed = [];
await pipelinePromise(
	Readable.from(["duplex"]),
	Duplex.from(webUpper()),
	collector(duplexed),
);
console.log("duplex from web transform", duplexed.join(","));

async function observeGeneratorInput(label, input, start) {
	const payload = { label };
	let transformSignal;
	let transformed;
	const done = pipelinePromise(
		input,
		(source, { signal }) => {
			transformSignal = signal;
			console.log(label, "input", source === input, typeof source.next);
			transformed = (async function* () {
				for await (const chunk of source) yield chunk;
			})();
			return transformed;
		},
		async (source, { signal }) => {
			console.log(label, "chain", source === transformed, signal === transformSignal);
			let received;
			for await (const chunk of source) received = chunk;
			return received;
		},
	);
	start(payload);
	console.log(label, "result", (await done) === payload, transformSignal.aborted);
}

const readableInput = new Readable({ objectMode: true, read() {} });
await observeGeneratorInput("readable", readableInput, (chunk) => {
	readableInput.push(chunk);
	readableInput.push(null);
});
const duplexInput = new PassThrough({ objectMode: true });
await observeGeneratorInput("duplex", duplexInput, (chunk) => duplexInput.end(chunk));
const nonIterable = new PassThrough({ objectMode: true });
nonIterable[Symbol.asyncIterator] = undefined;
await observeGeneratorInput("non-iterable duplex", nonIterable, (chunk) =>
	nonIterable.end(chunk),
);

const { EventEmitter } = await import("node:events");
const legacyInput = new EventEmitter();
legacyInput.readable = true;
legacyInput.pipe = () => {};
await observeGeneratorInput("legacy", legacyInput, (chunk) => {
	legacyInput.emit("data", chunk);
	legacyInput.readable = false;
	legacyInput.emit("end");
});

const proxyChunks = [];
const lastGenerator = await new Promise((resolve, reject) => {
	const proxy = pipeline(
		Readable.from([1, 2]),
		async function* (source) {
			for await (const number of source) yield { number };
			return "generator return";
		},
		(error, value) => (error ? reject(error) : resolve(value)),
	);
	proxy.on("data", (chunk) => proxyChunks.push(chunk.number));
});
console.log("generator destination", proxyChunks.join(","), lastGenerator);
const retainedOutput = new PassThrough({ objectMode: true });
await pipelinePromise(
	Readable.from([1]),
	async function* (source) {
		for await (const chunk of source) yield chunk + 1;
	},
	retainedOutput,
	{ end: false },
);
console.log("open generator sink", retainedOutput.writableEnded, retainedOutput.read());
retainedOutput.end();

for (const failingSide of ["source", "transform", "iteration", "sink", "abort"]) {
	const failure = new Error(failingSide);
	const outer = new AbortController();
	const destroys = [];
	function observeDestroy(side) {
		return (error, callback) => {
			destroys.push(`${side}:${error === failure ? "failure" : error?.code}`);
			callback(error);
		};
	}
	const src = new Readable({
		objectMode: true,
		read() {},
		destroy: observeDestroy("source"),
	});
	const dst = new Writable({
		objectMode: true,
		write(chunk, encoding, callback) {
			if (failingSide === "abort") outer.abort(failure);
			callback(failingSide === "sink" ? failure : undefined);
		},
		destroy: observeDestroy("sink"),
	});
	src[Symbol.asyncIterator] = undefined;
	let stageSignal;
	const piped = pipelinePromise(
		src,
		async function* (source, { signal }) {
			stageSignal = signal;
			try {
				if (failingSide === "transform") throw failure;
				for await (const chunk of source) {
					if (failingSide === "iteration") throw failure;
					yield chunk;
				}
			} finally {
				destroys.push("finally");
			}
		},
		dst,
		{ signal: outer.signal },
	);
	if (failingSide === "source") src.destroy(failure);
	else src.push(failingSide);
	const error = await piped.catch((cause) => cause);
	console.log(
		"failure",
		failingSide,
		error === failure || error.cause === failure,
		stageSignal.aborted,
		destroys.join(","),
	);
}

let unusedReason;
const unused = new Readable({
	read() {},
	destroy(error, callback) {
		unusedReason = error;
		callback(error);
	},
});
unused[Symbol.asyncIterator] = null;
const earlyValue = await pipelinePromise(unused, async (source) => {
	const result = await source.return("early");
	console.log("unstarted iterator", result.done, unused.destroyed);
	return result.value;
});
console.log("unused source", earlyValue, unused.destroyed, unusedReason?.code);

const queuedSource = new PassThrough({ objectMode: true });
queuedSource[Symbol.asyncIterator] = null;
const queued = pipelinePromise(queuedSource, async (source) => {
	const next = source.next();
	const stop = source.return("stopped");
	queuedSource.write("queued");
	console.log(
		"queued return",
		(await next).value,
		(await stop).value,
		(await source.next()).done,
	);
});
await queued;

const proxyError = new Promise((resolve) => process.once("uncaughtException", resolve));
const openProxyValue = await pipelinePromise(
	[1],
	async function* (source) {
		for await (const chunk of source) yield chunk;
	},
	{ end: false },
);
console.log("open generator proxy", openProxyValue, (await proxyError).code);

const regular = Buffer.alloc(17);
const short = Buffer.alloc(11);

async function sharedWriteState() {
	let calls = 0;
	let total = 0;
	let checksum = 0;
	let seen = 0;
	let divertedBytes = 0;
	let inFlight;
	const side = new PassThrough();
	side.on("data", (chunk) => {
		divertedBytes += chunk.length;
		inFlight = [
			first.writableLength,
			second.writableLength,
			first._writableState.writing,
			second._writableState.writing,
			total,
		].join("/");
	});
	const source = new Readable({
		read() {
			this.push(
				calls++ < 64 ? regular : calls <= 65 ? short : calls <= 68 ? regular : null,
			);
		},
	});
	const first = new Transform({
		transform(data, encoding, callback) {
			total += data.length;
			callback(null, data);
		},
	});
	const second = new Transform({
		transform(data, encoding, callback) {
			total += data.length;
			const output = data.length === 11 ? side : this;
			output.push(data);
			callback();
		},
	});
	const sink = new Writable({
		write(data, encoding, callback) {
			checksum += total;
			total += data.length;
			seen++;
			callback();
		},
	});
	await pipelinePromise(source, first, second, sink);
	side.end();
	console.log("shared transform state", seen, total, checksum, divertedBytes, inFlight);
}
await sharedWriteState();

async function mappedViewsAtADivertedPipe() {
	const backing = Buffer.alloc(96);
	const input = backing.subarray(9, 41);
	const shortInput = backing.subarray(65, 73);
	let reads = 0;
	let transformed = 0;
	let written = 0;
	const diverted = new PassThrough();
	const views = [];
	diverted.on("data", (view) => {
		views.push(view);
		view[0]++;
	});
	const source = new Readable({
		read() {
			this.push(reads++ < 64 ? input : reads <= 66 ? shortInput : null);
		},
	});
	const mapping = new Transform({
		transform(data, encoding, callback) {
			transformed += data.length;
			callback(null, data.subarray(1, -1));
		},
	});
	const router = new Transform({
		transform(data, encoding, callback) {
			const destination = data.length === 6 ? diverted : this;
			destination.push(data);
			callback();
		},
	});
	const sink = new Writable({
		write(data, encoding, callback) {
			written += data.length;
			callback();
		},
	});
	await pipelinePromise(source, mapping, router, sink);
	diverted.end();
	console.log(
		"mapped views",
		transformed,
		written,
		views.length,
		views[0] !== views[1],
		views[0].buffer === backing.buffer,
		views[0].byteOffset - backing.byteOffset,
		shortInput[1],
	);
}
await mappedViewsAtADivertedPipe();

async function pushLookupAroundSubarray(transform) {
	const backing = Buffer.alloc(96);
	const input = backing.subarray(8, 40);
	const short = backing.subarray(64, 72);
	const overrides = backing.subarray(80, 88);
	const diverted = new PassThrough();
	const views = [];
	diverted.on("data", (chunk) => views.push(chunk));
	const stage = new Transform({ transform });
	const push = stage.push;
	let returned;
	let replacedPush = 0;
	overrides.subarray = function (start, end) {
		stage.push = function (view) {
			if (view === returned) replacedPush++;
			return push.call(this, view);
		};
		returned = Buffer.prototype.subarray.call(this, start, end);
		return returned;
	};
	let sent = 0;
	const source = new Readable({
		read() {
			this.push(
				sent++ < 64 ? input : sent === 65 ? short : sent === 66 ? overrides : null,
			);
		},
	});
	const router = new Transform({
		transform(chunk, encoding, callback) {
			const destination = chunk.length === 6 ? diverted : this;
			destination.push(chunk);
			callback();
		},
	});
	let bytes = 0;
	const sink = new Writable({
		write(chunk, encoding, callback) {
			bytes += chunk.length;
			callback();
		},
	});
	await pipelinePromise(source, stage, router, sink);
	diverted.end();
	console.log(
		"explicit view push",
		bytes,
		replacedPush,
		views.length,
		views[1] === returned,
		views.map((view) => view.byteOffset - backing.byteOffset).join(","),
	);
}
await pushLookupAroundSubarray(function (chunk, encoding, callback) {
	this.push(chunk.subarray(1, -1));
	callback();
});
await pushLookupAroundSubarray(function (chunk, encoding, callback) {
	const view = chunk.subarray(1, -1);
	this.push(view);
	callback();
});
