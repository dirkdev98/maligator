import { AsyncLocalStorage } from "node:async_hooks";
import { PassThrough, Readable } from "node:stream";
import { pipeline as pipelinePromise } from "node:stream/promises";

const log = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

const pass = new PassThrough();
console.log(typeof pass.read, pass.read.length);
pass.write("hello ");
pass.write("world");
await tick();
console.log(
	pass.readableLength,
	String(pass.read(3)),
	pass.readableLength,
	String(pass.read()),
	pass.read(),
);
pass.end();
pass.on("end", () => log.push("end"));
await tick();
console.log(pass.read(), log.join(","));

let index = 0;
const counter = new Readable({
	highWaterMark: 4,
	read() {
		index += 1;
		this.push(index <= 3 ? `c${index}` : null);
	},
});
const seen = [];
counter.on("readable", () => {
	let chunk;
	while ((chunk = counter.read()) !== null) seen.push(String(chunk));
	seen.push("|");
});
await new Promise((resolve) => counter.on("end", resolve));
console.log(seen.join(""), counter.readableEnded);

const context = new AsyncLocalStorage();
const readableTicks = [];
const tickSource = new Readable({ objectMode: true, highWaterMark: 1, read() {} });
tickSource.on("readable", () => {
	readableTicks.push(`readable:${context.getStore()}:${tickSource.readableLength}`);
});
await tick();
for (const label of ["first", "second", "third"]) {
	context.run(label, () => {
		for (let index = 0; index < 3; index++) {
			readableTicks.push(`push:${tickSource.push(index)}:${tickSource.read()}`);
		}
	});
	if (label === "second") {
		process.nextTick(() => {
			readableTicks.push("marker");
			tickSource.once("readable", () => readableTicks.push("late listener"));
		});
	}
}
tickSource.push(undefined);
await tick();
console.log("queued-readable", readableTicks.join(","), tickSource.read());
tickSource.destroy();

const objects = new Readable({ objectMode: true, read() {} });
objects.push({ a: 1 });
objects.push({ b: 2 });
objects.push(null);
console.log(
	JSON.stringify(objects.read()),
	JSON.stringify(objects.read(5)),
	objects.read(),
	objects.readableLength,
);
await tick();
console.log(objects.read());

const text = new Readable({ encoding: "utf8", read() {} });
text.push("abc");
text.push("def");
console.log(text.read(4), text.read(1), text.read(), text.read());

const big = new Readable({ highWaterMark: 2, read() {} });
big.read(100);
console.log(big.readableHighWaterMark);
try {
	big.read(2 ** 31);
} catch (error) {
	console.log(error.code, error.name);
}

const zero = new Readable({ read() {} });
zero.push(Buffer.from("xyz"));
console.log(
	zero.read(0),
	zero.readableLength,
	String(zero.read("2")),
	String(zero.read(10)),
);
zero.push(null);
console.log(String(zero.read(10)), zero.read());

const sized = new Readable({ read() {} });
sized.push(Buffer.from("abcd"));
let sizeCoercions = 0;
const size = {
	toString() {
		sizeCoercions++;
		return "\u20031";
	},
};
console.log(
	"decimal size prefixes",
	String(sized.read(size)),
	sizeCoercions,
	String(sized.read("1e3")),
	sized.read("0x10"),
	String(sized.read()),
);

const initialFlow = [];
let initialReads = 0;
const initial = new Readable({
	read() {
		initialFlow.push("read-before");
		this.push(initialReads++ === 0 ? "x" : null);
		initialFlow.push("read-after");
	},
});
initial.on("data", (chunk) => initialFlow.push(`data:${chunk}`));
initialFlow.push("before");
initial.push("a");
initialFlow.push("after");
process.nextTick(() => initialFlow.push("tick"));
await tick();
console.log("initial-flow", initialFlow.join(","));

const synchronousEnd = [];
const synchronous = new Readable({
	read() {
		synchronousEnd.push("read-before");
		this.push("x");
		this.push(null);
		synchronousEnd.push("read-after");
	},
});
synchronous.on("data", (chunk) => synchronousEnd.push(`data:${chunk}`));
synchronousEnd.push("attached");
process.nextTick(() => synchronousEnd.push("tick"));
await tick();
console.log("synchronous-end", synchronousEnd.join(","));

const bufferedEnd = [];
const bufferedInitial = new Readable({
	read() {
		bufferedEnd.push("unexpected-read");
	},
});
bufferedInitial.push("a");
bufferedInitial.push("b");
bufferedInitial.push(null);
bufferedInitial.on("data", (chunk) => bufferedEnd.push(`data:${chunk}`));
bufferedEnd.push("attached");
process.nextTick(() => bufferedEnd.push("tick"));
await tick();
console.log("buffered-end", bufferedEnd.join(","));

const laterFlow = [];
const later = new Readable({ read() {} });
later.on("data", (chunk) => laterFlow.push(`data:${chunk}`));
await tick();
laterFlow.push("before");
later.push("later");
laterFlow.push("after");
later.push(null);
await tick();
console.log("later-flow", laterFlow.join(","));

const { Transform, Writable, pipeline } = await import("node:stream");
const lifecycle = [];
const upper = new Transform({
	transform(chunk, encoding, callback) {
		callback(null, String(chunk).toUpperCase());
	},
});
for (const event of ["data", "prefinish", "end", "finish", "close"]) {
	upper.on(event, (value) =>
		lifecycle.push(value === undefined ? event : `${event}:${value}`),
	);
}
upper.end("x");
await new Promise((resolve) => setTimeout(resolve, 20));
console.log(lifecycle.join(","), upper.destroyed);

const sinkEvents = [];
const sink = new Writable({
	write(chunk, encoding, callback) {
		callback();
	},
});
for (const event of ["prefinish", "finish", "close"])
	sink.on(event, () => sinkEvents.push(event));
sink.end("y");
const kept = new Readable({ autoDestroy: false, read() {} });
kept.resume();
kept.push(null);
await new Promise((resolve) => setTimeout(resolve, 10));
console.log(sinkEvents.join(","), sink.destroyed, kept.readableEnded, kept.destroyed);

const buffered = new PassThrough();
buffered.end("abc");
buffered.on("finish", () => {});
await tick();
console.log(String(buffered.read()), buffered.read(), buffered.readableEnded);
await tick();
console.log(buffered.readableEnded, buffered.destroyed);

const fs = await import("node:fs");
const os = await import("node:os");
const path = await import("node:path");
const crypto = await import("node:crypto");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mal-stream-read-"));
const file = path.join(directory, "input.txt");
fs.writeFileSync(file, "hash me through a pipeline\n");
const hash = crypto.createHash("sha256");
await new Promise((resolve, reject) =>
	pipeline(fs.createReadStream(file), hash, (error) =>
		error ? reject(error) : resolve(),
	),
);
console.log(hash.read().toString("hex"));
fs.rmSync(directory, { recursive: true, force: true });

const slow = new Writable({
	highWaterMark: 5,
	write(chunk, encoding, callback) {
		setTimeout(callback, 1);
	},
});
slow.write("abc");
slow.write("de");
console.log(
	slow.writableLength,
	slow.writableHighWaterMark,
	slow.writableObjectMode,
	Object.hasOwn(slow, "writableObjectMode"),
);
const objectDuplex = new PassThrough({ objectMode: true });
console.log(
	objectDuplex.writableObjectMode,
	objectDuplex.writableHighWaterMark,
	"writableLength" in Writable.prototype,
);
await new Promise((resolve) => slow.end(resolve));

for (const removal of ["once", "remove", "removeAll"]) {
	const source = new Readable({ read() {} });
	console.log("initially paused", source.isPaused());
	let onReadable;
	const ready = new Promise((resolve) => {
		onReadable = resolve;
		if (removal === "once") source.once("readable", onReadable);
		else source.on("readable", onReadable);
	});
	source.push("resumed");
	await ready;
	if (removal === "remove") source.removeListener("readable", onReadable);
	if (removal === "removeAll") source.removeAllListeners("readable");
	const chunks = [];
	const ended = new Promise((resolve) => source.on("end", resolve));
	source.on("data", (chunk) => chunks.push(chunk.toString()));
	source.push(null);
	await ended;
	console.log("flow after", removal, chunks.join());
}

const explicitlyPaused = new Readable({ read() {} });
const pauseReady = new Promise((resolve) => explicitlyPaused.once("readable", resolve));
explicitlyPaused.push("paused");
await pauseReady;
explicitlyPaused.pause();
const pauseChunks = [];
explicitlyPaused.on("data", (chunk) => pauseChunks.push(chunk.toString()));
await Promise.resolve();
console.log("explicit pause retained", explicitlyPaused.isPaused(), pauseChunks.length);
const pauseEnd = new Promise((resolve) => explicitlyPaused.on("end", resolve));
explicitlyPaused.resume();
explicitlyPaused.push(null);
await pauseEnd;
console.log("explicit resume", pauseChunks.join());

const fresh = new Readable({ read() {} });
console.log(
	"disturbed initial",
	fresh.readableDidRead,
	fresh.readableAborted,
	Readable.isDisturbed(fresh),
);
fresh.push("value");
fresh.read(0);
console.log("disturbed buffered", fresh.readableDidRead, Readable.isDisturbed(fresh));
fresh.read(1);
console.log(
	"disturbed read",
	fresh.readableDidRead,
	fresh.readableAborted,
	Readable.isDisturbed(fresh),
);
fresh.destroy();
console.log(
	"disturbed aborted",
	fresh.readableDidRead,
	fresh.readableAborted,
	Readable.isDisturbed(fresh),
);
const emptyFinished = new Readable({
	read() {
		this.push(null);
	},
});
const emptyEnd = new Promise((resolve) => emptyFinished.once("end", resolve));
emptyFinished.resume();
await emptyEnd;
console.log(
	"disturbed ended",
	emptyFinished.readableDidRead,
	emptyFinished.readableAborted,
	Readable.isDisturbed(emptyFinished),
);

const immediate = Readable.from([1, 2, 3]);
console.log(
	"from immediate",
	immediate.readableHighWaterMark,
	immediate.read(),
	immediate.read(),
	immediate.read(),
);
const singleBuffer = Buffer.from("buffer");
Object.setPrototypeOf(singleBuffer, Object.create(Buffer.prototype));
console.log("from buffer identity", Readable.from(singleBuffer).read() === singleBuffer);
console.log("from string", Readable.from("string").read());
function* mixedValues() {
	yield "first";
	yield Promise.resolve("second");
	yield "third";
}
const mixed = Readable.from(mixedValues());
console.log("from sync generator", mixed.read());
const remaining = [];
for await (const value of mixed) remaining.push(value);
console.log("from promised values", remaining.join());
async function* asynchronousValues() {
	yield "async";
}
const asynchronous = Readable.from(asynchronousValues());
console.log("from async pending", asynchronous.read());
const asynchronousChunks = [];
for await (const value of asynchronous) asynchronousChunks.push(value);
console.log("from async values", asynchronousChunks.join());

console.log(
	"from single HWM",
	Readable.from("value").readableHighWaterMark,
	Readable.from(Buffer.from("value")).readableHighWaterMark,
);
console.log(
	"from byte read",
	Readable.from(["a", "b"], { objectMode: false }).read(2).toString(),
);
const promisedChunk = Promise.resolve("preserved");
let asyncStep = 0;
const asyncPromiseSource = Readable.from({
	[Symbol.asyncIterator]() {
		return this;
	},
	async next() {
		return asyncStep++ === 0 ? { done: false, value: promisedChunk } : { done: true };
	},
});
const asyncPromiseEnd = new Promise((resolve) => asyncPromiseSource.once("end", resolve));
asyncPromiseSource.once("data", (chunk) =>
	console.log("from async promise identity", chunk === promisedChunk),
);
await asyncPromiseEnd;

// A flowing source prefetches before delivering the previous chunk.
async function flowScenario(
	name,
	{ onData, onRead, pipe, highWaterMark, objectMode } = {},
) {
	const log = [];
	let reads = 0;
	const source = new Readable({
		highWaterMark,
		objectMode,
		read(size) {
			reads += 1;
			log.push(`read${reads}:${this.readableLength}`);
			if (onRead?.(this, reads, size, log)) return;
			this.push(reads <= 4 ? Buffer.alloc(4, 96 + reads) : null);
		},
	});
	const done = new Promise((resolve) => source.on("close", resolve));
	if (pipe) {
		pipe(source, log);
	} else {
		source.on("data", (chunk) => {
			log.push(`data:${chunk}:${source.readableLength}`);
			onData?.(source, String(chunk), log);
		});
	}
	source.on("end", () => log.push("end"));
	source.on("error", (error) => log.push(`error:${error.message}`));
	await done;
	console.log("flow", name, log.join(" "));
}
await flowScenario("plain");
await flowScenario("nested read", {
	onData: (source, chunk, log) => chunk === "bbbb" && log.push(`nested:${source.read()}`),
});
await flowScenario("objects keep the prefetched head visible to a nested read", {
	objectMode: true,
	highWaterMark: 2,
	onRead(source, n) {
		if (n > 4) return false;
		const room = source.push(n === 2 ? undefined : n);
		console.log(
			"object push",
			n,
			room,
			source.readableLength,
			source._readableState.buffer
				.slice(source._readableState.bufferIndex)
				.map(String)
				.join(","),
		);
		return true;
	},
	onData(source, chunk, log) {
		if (chunk === "1") log.push(`nested:${source.read()}`);
	},
});
await flowScenario("objects use a replaced read on the next pull", {
	objectMode: true,
	onData(source, chunk, log) {
		if (chunk !== "aaaa") return;
		const read = source.read;
		source.read = function (size) {
			log.push(`public read:${size}`);
			source.read = read;
			return read.call(this, size);
		};
	},
});
await flowScenario("each pull uses the current highWaterMark", {
	highWaterMark: 8,
	onRead(source, n, size, log) {
		log.push(`size:${size}`);
		if (n === 2) source._readableState.highWaterMark = 16;
	},
});
await flowScenario("a producer pushes to its current readable state", {
	onRead(source, n, size, log) {
		if (n !== 3) return false;
		const original = source._readableState;
		const other = new Readable({ read() {} });
		source._readableState = other._readableState;
		source.push(Buffer.from("elsewhere"));
		log.push(`alternate:${other.readableLength}:${original.length}:${other.read()}`);
		source._readableState = original;
		source.push(Buffer.from("cccc"));
		return true;
	},
});
await flowScenario("reading through a shared state materializes its parked chunk", {
	highWaterMark: 4,
	onRead(source, n, size, log) {
		if (n !== 2) return false;
		source.push(Buffer.from("bbbb"));
		const alias = new Readable({ read() {} });
		alias._readableState = source._readableState;
		alias.read(0);
		log.push(
			`shared:${source.readableLength}:${alias._readableState.fastChunk === null}:${alias._readableState.buffer.length}`,
		);
		return true;
	},
});
await flowScenario("set encoding", {
	onData: (source, chunk) => chunk === "bbbb" && source.setEncoding("utf8"),
});
await flowScenario("read zero", {
	onData: (source, chunk, log) => chunk === "bbbb" && log.push(`zero:${source.read(0)}`),
});
await flowScenario("async push", {
	onRead: (source, n) =>
		n === 3 && (setImmediate(() => source.push(Buffer.from("xxxx"))), true),
});
await flowScenario("two pushes", {
	onRead: (source, n) =>
		n === 2 && (source.push(Buffer.from("yy")), source.push(Buffer.from("zz")), true),
});
await flowScenario("string push", {
	onRead: (source, n) => n === 2 && (source.push("strg"), true),
});
await flowScenario("push then end", {
	onRead: (source, n) =>
		n === 3 && (source.push(Buffer.from("wwww")), source.push(null), true),
});
await flowScenario("listener removed", {
	onData: (source, chunk) => chunk === "bbbb" && source.removeAllListeners("data"),
});
await flowScenario("flow observes a replaced data listener and emit", {
	onData(source, chunk, log) {
		if (chunk !== "aaaa") return;
		source.removeAllListeners("data");
		source.on("data", function (value) {
			log.push(`new:${value}:${this === source}`);
			if (String(value) !== "bbbb") return;
			const emit = source.emit;
			source.emit = function (name, ...args) {
				if (name === "data") log.push(`emit:${args[0]}`);
				return emit.call(this, name, ...args);
			};
		});
	},
});
await flowScenario("a pipe selector runs before the next data listener is chosen", {
	onData(source, chunk, log) {
		if (chunk !== "aaaa") return;
		const state = source._readableState;
		Object.defineProperty(state, "pipeOnData", {
			configurable: true,
			get() {
				Object.defineProperty(state, "pipeOnData", {
					configurable: true,
					writable: true,
					value: null,
				});
				source.removeAllListeners("data");
				source.on("data", (value) => log.push(`replacement:${value}`));
				log.push("selected");
				return null;
			},
		});
	},
});
await flowScenario("a piped destination replaces write between chunks", {
	pipe(source, log) {
		const dest = new Writable({
			write(chunk, encoding, done) {
				log.push(`sink:${chunk}:${this.writableLength}`);
				if (String(chunk) === "bbbb") {
					const emit = source.emit;
					source.emit = function (name, ...args) {
						if (name === "data") log.push(`emit:${args[0]}`);
						return emit.call(this, name, ...args);
					};
					const write = this.write;
					this.write = function (value, ...args) {
						log.push(`override:${value}`);
						return write.call(this, value, ...args);
					};
				}
				if (String(chunk) === "cccc")
					source.once("data", (value) => log.push(`also:${value}`));
				done();
			},
		});
		source.pipe(dest);
	},
});
await flowScenario("a ready pipe reads _write before its completion callback", {
	pipe(source, log) {
		const dest = new Writable({
			write(chunk, encoding, done) {
				log.push(`initial:${chunk}`);
				const publicWrite = this.write;
				this.write = function (value, ...args) {
					log.push(`public:${value}`);
					return publicWrite.call(this, value, ...args);
				};
				const onwrite = this._writableState.onwrite;
				Object.defineProperty(this, "_write", {
					configurable: true,
					get() {
						log.push(`get:${this.writableLength}`);
						this._writableState.onwrite = (...args) => {
							log.push(`onwrite:${this.writableLength}`);
							return onwrite(...args);
						};
						return (value, _encoding, callback) => {
							log.push(`replacement:${value}:${this.writableLength}`);
							callback();
						};
					},
				});
				done();
			},
		});
		source.pipe(dest);
	},
});
await flowScenario("an object pipe uses the current public write", {
	objectMode: true,
	pipe(source, log) {
		const dest = new Writable({
			objectMode: true,
			write(chunk, encoding, done) {
				log.push(`sink:${chunk}:${encoding}`);
				if (String(chunk) === "bbbb") {
					const write = this.write;
					this.write = function (value, ...args) {
						log.push(`public:${value}`);
						return write.call(this, value, ...args);
					};
				}
				done();
			},
		});
		source.pipe(dest);
	},
});
await flowScenario("a ready byte pipe reads its current destination", {
	pipe(source, log) {
		const other = new Writable({
			write(chunk, encoding, done) {
				log.push(`other:${chunk}`);
				done();
			},
		});
		other.write(Buffer.from("warm"));
		const dest = new Writable({
			write(chunk, encoding, done) {
				log.push(`original:${chunk}`);
				if (String(chunk) === "bbbb") source._readableState.pipes[0] = other;
				done();
			},
		});
		source.pipe(dest);
	},
});
await flowScenario("a pipe can return to event delivery between writes", {
	pipe(source, log) {
		const sink = new Writable({
			write(chunk, encoding, done) {
				log.push(`sink:${chunk}`);
				if (String(chunk) === "bbbb") {
					source._readableState.pipeOnData = null;
					const write = this.write;
					this.write = function (value, ...args) {
						log.push(`public:${value}`);
						return write.call(this, value, ...args);
					};
				}
				done();
			},
		});
		source.pipe(sink);
	},
});
{
	const source = new Readable({ read() {} });
	const order = [];
	source.resume();
	source.once("pause", () => {
		order.push(
			`inside:${source.readableFlowing}:${source.isPaused()}:${source._readableState.paused}`,
		);
		source.resume();
		order.push(`resumed:${source.readableFlowing}:${source.isPaused()}`);
	});
	source.pause();
	order.push(`returned:${source.readableFlowing}:${source.isPaused()}`);
	source.resume();
	source.destroy();
	source.pause();
	order.push(`destroyed:${source.readableFlowing}:${source.isPaused()}`);
	console.log("resume inside a pause listener", order.join(" "));
}
await flowScenario("a backpressured pipe resolves its pause hook after _write", {
	pipe(source, log) {
		const sink = new Writable({
			highWaterMark: 1,
			write(chunk, encoding, done) {
				log.push(`sink:${chunk}`);
				if (String(chunk) !== "bbbb") return done();
				const state = source._readableState;
				const pause = state.pipePause;
				state.pipePause = function () {
					log.push(`pause:${this === state}:${sink.writableNeedDrain}`);
					pause();
				};
				process.nextTick(done);
			},
		});
		source.pipe(sink);
	},
});
{
	const order = [];
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, encoding, done) {
			order.push(`write:${chunk}:${this.writableLength}`);
			queueMicrotask(done);
		},
	});
	const closed = new Promise((resolve) => sink.once("close", resolve));
	sink.once("drain", () => {
		order.push(`drain:${sink.writableLength}:${sink.writableNeedDrain}`);
		sink.end("end", () => order.push("ended"));
	});
	sink.once("finish", () => order.push("finish"));
	order.push(`accepted:${sink.write("first")}`);
	await closed;
	console.log("an asynchronous drain can start the final write", order.join(" "));
}
await flowScenario("a corked byte pipe resumes after its buffered write drains", {
	pipe(source, log) {
		const dest = new Writable({
			highWaterMark: 4,
			write(chunk, encoding, done) {
				log.push(`write:${chunk}:${this.writableLength}`);
				if (String(chunk) === "bbbb") {
					this.cork();
					const write = this.write;
					this.write = function (value, ...args) {
						const room = write.call(this, value, ...args);
						log.push(`public:${value}:${room}:${this.writableNeedDrain}`);
						return room;
					};
					process.nextTick(() => {
						log.push(`uncork:${this.writableLength}`);
						this.uncork();
					});
				}
				done();
			},
		});
		dest.on("drain", () => log.push("drain"));
		source.pipe(dest);
	},
});
{
	const log = [];
	const failure = new Error("sink failed");
	let reads = 0;
	const source = new Readable({
		read() {
			this.push(++reads <= 4 ? Buffer.from(String(reads)) : null);
		},
	});
	const sink = new Writable({
		write(chunk, encoding, done) {
			log.push(`write:${chunk}`);
			if (String(chunk) === "2") throw failure;
			done();
		},
		destroy(error, done) {
			log.push(
				`destroy:${error === failure}:${this.writableLength}:${this._writableState.sync}`,
			);
			done(error);
		},
	});
	sink.on("unpipe", () => log.push("unpipe"));
	try {
		await pipelinePromise(source, sink);
	} catch (error) {
		log.push(`rejected:${error === failure}:${source.destroyed}:${sink.destroyed}`);
	}
	console.log("ready pipe write throws", log.join(" "));
}
{
	const order = [];
	const sink = new Writable({
		write(chunk, encoding, done) {
			order.push(`inside:${this._writableState.sync}`);
			this._writableState.sync = false;
			done();
			order.push("returned");
		},
	});
	order.push(`initial:${sink._writableState.sync}`);
	sink.write("x", () => order.push("callback"));
	order.push(`after:${sink._writableState.sync}`);
	await new Promise((resolve) => sink.end(resolve));
	console.log("writable sync controls callback ordering", order.join(" "));
}
await flowScenario("a steady byte pipe bypasses public write on a Transform", {
	pipe(source, log) {
		const transform = new Transform({
			transform(chunk, encoding, done) {
				log.push(`transform:${chunk}:${this.writableLength}`);
				if (String(chunk) === "bbbb") {
					const write = this.write;
					this.write = function (value, ...args) {
						log.push(`public:${value}`);
						return write.call(this, value, ...args);
					};
				}
				done(null, chunk);
			},
		});
		transform.on("data", (chunk) => log.push(`out:${chunk}`));
		source.pipe(transform);
	},
});
{
	const order = [];
	let firstDone;
	const sink = new Writable({
		write(chunk, encoding, done) {
			firstDone ??= done;
			order.push(
				`write:${chunk}:${done === firstDone}:${done === this._writableState.onwrite}`,
			);
			done();
			if (String(chunk) === "a") this.write("b");
			order.push(`after:${chunk}:${this.writableLength}`);
		},
	});
	const bound = sink._writableState.onwrite;
	sink.write("a");
	sink.write("c");
	await new Promise((resolve) => sink.end(resolve));
	console.log(
		"nested writes share the stream's callback",
		order.join(" "),
		bound === firstDone,
	);
}
{
	const order = [];
	const sink = new Writable({
		write(chunk, encoding, done) {
			order.push(`write:${chunk}:${this.writableLength}`);
			if (String(chunk) === "a") this.write("b", () => order.push("callback:b"));
			done();
			order.push(`after:${chunk}:${this.writableLength}`);
		},
	});
	const original = sink._writableState.onwrite;
	sink._writableState.onwrite = function (...args) {
		order.push(`onwrite:${sink.writableLength}`);
		return original(...args);
	};
	sink.write("a", () => order.push("callback:a"));
	await new Promise((resolve) => sink.end(resolve));
	console.log(
		"an observed onwrite drains queued writes before returning",
		order.join(" "),
	);
}
{
	let count = 0,
		sum = 0,
		reads = 0;
	const events = [];
	const plain = Buffer.alloc(2);
	let consume = (chunk) => {
		count++;
		sum += chunk.length;
	};
	const source = new Readable({
		objectMode: true,
		read() {
			this.push(++reads > 7 ? null : reads === 5 ? observed : plain);
		},
	});
	const sink = new Writable({
		objectMode: true,
		write(chunk, encoding, done) {
			consume(chunk);
			done();
		},
	});
	const observed = Object.defineProperty(Buffer.alloc(2), "length", {
		get() {
			events.push(
				`inside:${count}:${sink.writableLength}:${sink._writableState.writing}:${sink._writableState.sync}`,
			);
			consume = (chunk) => {
				events.push(`replacement:${chunk.length}`);
			};
			const read = source._read;
			source._read = function (size) {
				events.push("new read");
				return read.call(this, size);
			};
			return 3;
		},
	});
	await pipelinePromise(source, sink);
	console.log(
		"an observed chunk replaces the following consumer and producer",
		count,
		sum,
		reads,
		events.join(" "),
	);
}
{
	const { EventEmitter } = await import("node:events");
	const previous = EventEmitter.captureRejections;
	EventEmitter.captureRejections = true;
	let reads = 0,
		count = 0;
	const chunk = Buffer.from("x");
	const source = new Readable({
		read() {
			this.push(++reads <= 6 ? chunk : null);
		},
	});
	EventEmitter.captureRejections = previous;
	const events = [];
	const result = {
		then() {
			events.push(`then:${count}`);
		},
	};
	const ended = new Promise((resolve) => source.once("end", resolve));
	source.on("data", () => {
		count++;
		return count === 4 ? result : undefined;
	});
	await ended;
	console.log(
		"a flowing listener can start returning a thenable",
		count,
		events.join(" "),
	);
}

{
	const events = [];
	let next = 0;
	const source = new Readable({
		objectMode: true,
		read() {
			this.push(++next <= 5 ? next : null);
		},
	});
	const read = source.read;
	const emit = source.emit;
	source.emit = function (name, ...args) {
		if (name === "readable") events.push(name);
		return emit.call(this, name, ...args);
	};
	source.once("resume", () => {
		source.read = function (size) {
			const chunk = read.call(this, size);
			if (chunk === null) events.push(size === 0 ? "poll" : "flow");
			return chunk;
		};
	});
	const done = new Promise((resolve) => source.once("end", resolve));
	source.resume();
	await done;
	console.log("readable notifications re-enter flowing read at EOF", ...events);
}

await flowScenario("pipe through", {
	pipe: (source, log) =>
		source.pipe(new PassThrough()).pipe(
			new Writable({
				write(chunk, encoding, callback) {
					log.push(
						`write:${chunk}:${source.readableLength}:${source._readableState.buffer.length}`,
					);
					callback();
				},
			}),
		),
});
await flowScenario("empty push", {
	onRead: (source, n) => n === 2 && (source.push(Buffer.alloc(0)), true),
});
await flowScenario("pause in data", {
	highWaterMark: 12,
	onData: (source, chunk, log) =>
		chunk === "bbbb" &&
		(source.pause(),
		setTimeout(() => {
			log.push(`resume:${source.readableLength}`);
			source.resume();
		}, 10)),
});
await flowScenario("destroy in data", {
	onRead: (source, n) =>
		n === 1 &&
		(source.push(Buffer.from("aaaa")),
		source.push(Buffer.from("bbbb")),
		source.push(Buffer.from("cccc")),
		true),
	onData: (source, chunk) => chunk === "aaaa" && source.destroy(),
});
await flowScenario("read throws", {
	onRead: (source, n) => {
		if (n !== 2) return false;
		source.push(Buffer.from("thrw"));
		throw new Error("boom");
	},
});

// Node's maybeReadMore fills the buffer to the high-water mark after any push, whether
// or not the stream flows, and an empty push only ends the pending read.
{
	const log = [];
	let reads = 0;
	const source = new Readable({
		read() {
			reads += 1;
			log.push(`read${reads}`);
			this.push(reads === 1 ? Buffer.alloc(0) : reads === 2 ? Buffer.from("x") : null);
		},
	});
	source.on("readable", () => {
		let chunk;
		while ((chunk = source.read()) !== null) log.push(`got:${chunk}`);
	});
	await new Promise((resolve) => source.on("end", resolve));
	console.log("readable empty push", log.join(" "));
}
{
	const log = [];
	let reads = 0;
	const source = new Readable({
		highWaterMark: 8,
		read() {
			reads += 1;
			log.push(`read${reads}:${this.readableLength}`);
			if (reads <= 3) this.push("abc");
		},
	});
	source.push("x");
	await tick();
	console.log(
		"no consumer",
		log.join(" "),
		source.readableLength,
		source.readableFlowing,
	);
}
{
	const log = [];
	let reads = 0;
	const source = new Readable({
		read() {
			reads += 1;
			setImmediate(() =>
				this.push(reads === 1 ? Buffer.alloc(0) : reads < 4 ? "ab" : null),
			);
		},
	});
	source.on("data", (chunk) => log.push(`data:${chunk.length}`));
	await new Promise((resolve) => source.on("end", resolve));
	console.log("async empty push", reads, log.join(" "));
}
{
	const log = [];
	let reads = 0;
	const source = new Readable({
		highWaterMark: 6,
		read() {
			reads += 1;
			log.push(`read${reads}:${this.readableLength}`);
			this.push(reads < 6 ? "ab" : null);
		},
	});
	source.on("data", (chunk) => log.push(`data:${chunk}`));
	source.pause();
	await tick();
	console.log("data then pause", log.join(" "), source.readableLength, source.isPaused());
}
