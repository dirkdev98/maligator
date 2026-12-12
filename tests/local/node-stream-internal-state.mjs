// Node's own ReadableState/WritableState fields that libraries such as undici and
// readable-stream read directly, checked while data moves through the stream.
import { Duplex, PassThrough, Readable, Transform, Writable } from "node:stream";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const shape = (value) =>
	Array.isArray(value)
		? `array(${value.length})`
		: value === null
			? "null"
			: typeof value;

{
	const readable = new Readable({ read() {} });
	const state = readable._readableState;
	console.log(
		"fresh readable:",
		["buffer", "bufferIndex", "length", "flowing", "pipes", "errored", "closeEmitted"]
			.map(
				(key) =>
					`${key}=${typeof state[key] === "object" ? shape(state[key]) : state[key]}`,
			)
			.join(" "),
		`readableFlowing=${readable.readableFlowing}`,
	);
}

{
	const readQueue = (state, name) => state[name];
	for (const name of ["buffer", "pipes"]) {
		const first = new Readable()._readableState;
		const second = new Readable()._readableState;
		const queue = readQueue(first, name);
		const keys = Reflect.ownKeys(first);
		const descriptor = Object.getOwnPropertyDescriptor(second, name);
		const other = readQueue(second, name);
		console.log(
			`own ${name}: ${keys.includes(name)} ${Object.keys(first).includes(name)}`,
			`descriptor=${descriptor.writable}/${descriptor.enumerable}/${descriptor.configurable}`,
			`empty=${Array.isArray(queue) && queue.length === 0}`,
			`identity=${queue === readQueue(first, name)}/${other === descriptor.value}/${queue !== other}`,
		);
	}
	console.log(
		"state key order:",
		Object.keys(new Readable()._readableState)
			.filter((key) =>
				["highWaterMark", "buffer", "bufferIndex", "length", "pipes"].includes(key),
			)
			.join(" "),
	);
}

{
	const state = new Readable()._readableState;
	const inherited = Object.create(state);
	const copy = { ...state };
	const proxy = new Proxy(state, {});
	console.log(
		"queue values through reflection:",
		copy.buffer === inherited.buffer,
		Object.entries(proxy).find(([key]) => key === "pipes")[1] === copy.pipes,
	);
}

{
	const state = new Readable()._readableState;
	state.buffer = undefined;
	delete state.pipes;
	const frozen = Object.freeze(new Readable()._readableState);
	console.log(
		"replacing lazy queues:",
		Object.hasOwn(state, "buffer") && state.buffer === undefined,
		!Object.hasOwn(state, "pipes"),
		Object.isFrozen(frozen),
		Object.getOwnPropertyDescriptor(frozen, "buffer").value === frozen.buffer,
		Array.isArray(frozen.buffer),
	);
}

{
	// undici consumes a body by walking `buffer` from `bufferIndex`.
	const readable = new Readable({ objectMode: true, read() {} });
	const state = readable._readableState;
	for (const name of ["a", "b", "c"]) readable.push({ name });
	const pending = () =>
		state.buffer
			.slice(state.bufferIndex)
			.map((chunk) => chunk.name)
			.join("");
	console.log(`queued: length=${state.length} pending=${pending()}`);
	const first = readable.read();
	console.log(
		`after one read: got=${first.name} bufferIndex=${state.bufferIndex} consumed=${shape(state.buffer[0])} pending=${pending()} length=${state.length}`,
	);
	readable.read();
	readable.read();
	console.log(
		`drained: buffer=${shape(state.buffer)} bufferIndex=${state.bufferIndex} length=${state.length}`,
	);
}

{
	const readable = new Readable({ read() {} });
	readable.push("ab");
	readable.push("cd");
	const state = readable._readableState;
	const bytes = state.buffer.slice(state.bufferIndex).map(String).join("");
	console.log(
		`byte chunks: ${state.buffer.length} chunks, text=${bytes}, length=${state.length}`,
	);
	readable.setEncoding("utf8");
	console.log(
		`after setEncoding: chunks=${JSON.stringify(state.buffer.slice(state.bufferIndex))}`,
	);
}

{
	const readable = new Readable({ read() {} });
	const state = readable._readableState;
	const flowing = () => `${state.flowing}/${readable.readableFlowing}`;
	const seen = [flowing()];
	readable.on("data", () => {});
	seen.push(flowing());
	readable.pause();
	seen.push(flowing());
	readable.resume();
	seen.push(flowing());
	console.log(`flowing through data/pause/resume: ${seen.join(" ")}`);
	const other = new Readable({ read() {} });
	other.on("readable", () => {});
	console.log(`flowing with a readable listener: ${other._readableState.flowing}`);
}

{
	const source = new Readable({ read() {} });
	const first = new PassThrough();
	const second = new PassThrough();
	source.pipe(first);
	source.pipe(second, { end: false });
	const pipes = source._readableState.pipes;
	console.log(
		`pipes: ${pipes.length} first=${pipes[0] === first} second=${pipes[1] === second}`,
	);
	source.unpipe(first);
	console.log(
		`after unpipe: ${source._readableState.pipes.length} remaining=${source._readableState.pipes[0] === second}`,
	);
	source.unpipe();
	console.log(`after unpipe all: ${source._readableState.pipes.length}`);
}

{
	const duplex = new Duplex({
		read() {},
		write(chunk, encoding, callback) {
			callback();
		},
	});
	const error = new Error("boom");
	duplex.on("error", () => {});
	duplex.destroy(error);
	console.log(
		`errored: readable=${duplex._readableState.errored === error} writable=${duplex._writableState.errored === error} closeEmitted=${duplex._readableState.closeEmitted}`,
	);
	await tick();
	console.log(
		`after close: readable=${duplex._readableState.closeEmitted} writable=${duplex._writableState.closeEmitted}`,
	);
}

{
	const log = [];
	let pending;
	const writable = new Writable({
		write(chunk, encoding, callback) {
			log.push(`write ${chunk} writing=${this._writableState.writing}`);
			pending = callback;
		},
	});
	const state = writable._writableState;
	console.log(
		`fresh writable: corked=${state.corked} writing=${state.writing} writableCorked=${writable.writableCorked}`,
	);
	writable.write("a");
	console.log(`during write: writing=${state.writing} length=${state.length}`);
	pending();
	console.log(`after callback: writing=${state.writing} length=${state.length}`);
	await tick();
	writable.cork();
	writable.cork();
	writable.write("b");
	writable.write("c");
	console.log(
		`corked twice: corked=${state.corked} writableCorked=${writable.writableCorked} length=${writable.writableLength} writes=${log.length}`,
	);
	writable.uncork();
	console.log(`uncorked once: corked=${state.corked} writes=${log.length}`);
	writable.uncork();
	console.log(`uncorked: corked=${state.corked} writes=${log.length}`);
	pending();
	await tick();
	pending();
	await tick();
	writable.cork();
	writable.write("d");
	writable.end();
	console.log(`end uncorks: corked=${state.corked} writes=${log.length}`);
	pending();
	await tick();
	console.log(log.join(" | "));
}

{
	const chunks = [];
	const through = new PassThrough();
	through.on("data", (chunk) => chunks.push(String(chunk)));
	through.cork();
	through.write("x");
	through.write("y");
	await tick();
	console.log(`corked passthrough delivered: ${chunks.join("")}`);
	through.uncork();
	await tick();
	console.log(`uncorked passthrough delivered: ${chunks.join("")}`);
}

{
	const log = [];
	const text = (chunks) => chunks.map(({ chunk }) => String(chunk)).join(",");
	const writable = new Writable({
		writev(chunks, callback) {
			log.push(`writev ${text(chunks)} allBuffers=${chunks.allBuffers}`);
			callback();
		},
	});
	writable.write("a", () => log.push("cb a"));
	writable.cork();
	writable.write("b", () => log.push("cb b"));
	writable.write("c", () => log.push("cb c"));
	writable.uncork();
	await tick();
	console.log(`writev only: ${log.join(" | ")}`);
}

{
	const log = [];
	let pending;
	const writable = new Writable({
		write(chunk, encoding, callback) {
			log.push(`write ${chunk}`);
			pending = callback;
		},
		writev(chunks, callback) {
			log.push(`writev ${chunks.map(({ chunk }) => String(chunk)).join(",")}`);
			pending = callback;
		},
	});
	for (const chunk of ["1", "2", "3"])
		writable.write(chunk, () => log.push(`cb ${chunk}`));
	console.log(`writes behind a pending write: length=${writable.writableLength}`);
	pending();
	console.log(
		`after the first write: writing=${writable._writableState.writing} length=${writable.writableLength}`,
	);
	pending();
	await tick();
	console.log(`batched: ${log.join(" | ")}`);
}

{
	// undici's BodyReadable: collect the buffered chunks, then resume and drain.
	const body = new Readable({ read() {} });
	body.push("he");
	body.push("llo");
	const collected = [];
	await tick();
	const state = body._readableState;
	for (let n = state.bufferIndex; n < state.buffer.length; n++)
		collected.push(String(state.buffer[n]));
	body.on("end", () =>
		console.log(`body: ${collected.join("")} endEmitted=${state.endEmitted}`),
	);
	body.push(null);
	body.resume();
	while (body.read() !== null);
	await tick();
}

{
	// A Transform's push reaches the destination before the write that carried it completes.
	const log = [];
	const identity = () =>
		new Transform({ transform: (chunk, encoding, callback) => callback(null, chunk) });
	for (const mid of [new PassThrough(), identity()]) {
		const sink = new Writable({
			write(chunk, encoding, callback) {
				log.push(
					`sink ${chunk.length}: length=${mid.writableLength} writing=${mid._writableState.writing}`,
				);
				callback();
			},
		});
		mid.pipe(sink);
		mid.on("data", (chunk) =>
			log.push(`data ${chunk.length}: length=${mid.writableLength}`),
		);
		mid.write(Buffer.alloc(3), () => log.push("cb 3"));
		mid.write(Buffer.alloc(5));
		log.push(`after writes: length=${mid.writableLength}`);
		await tick();
	}
	console.log(`transform write completion: ${log.join(" | ")}`);
}
