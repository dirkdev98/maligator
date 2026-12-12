// A Transform holds each write's callback while its readable side holds its
// highWaterMark or more, so a paused Transform pushes back on its writer instead of
// buffering without bound.
import { PassThrough, pipeline, Readable, Transform, Writable } from "node:stream";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const chunk = (fill) => Buffer.alloc(4096, fill);

async function writeUntilRead(label, stream, writes = 6) {
	const log = [];
	let completed = 0;
	stream.on("drain", () =>
		log.push(`drain w=${stream.writableLength} r=${stream.readableLength}`),
	);
	for (let i = 0; i < writes; i++) {
		const accepted = stream.write(chunk(i), () => completed++);
		log.push(
			`write ${i}: ${accepted} w=${stream.writableLength} r=${stream.readableLength}`,
		);
	}
	await tick();
	log.push(
		`paused: callbacks=${completed} w=${stream.writableLength} r=${stream.readableLength} needDrain=${stream.writableNeedDrain}`,
	);
	let reads = 0;
	while (stream.read() !== null) reads++;
	log.push(`read ${reads}: w=${stream.writableLength} r=${stream.readableLength}`);
	await tick();
	while (stream.read() !== null) reads++;
	await tick();
	log.push(
		`drained: callbacks=${completed} reads=${reads} w=${stream.writableLength} r=${stream.readableLength}`,
	);
	console.log(`${label}\n  ${log.join("\n  ")}`);
}

await writeUntilRead("PassThrough", new PassThrough({ highWaterMark: 8192 }));
await writeUntilRead(
	"Transform calling back with data",
	new Transform({
		highWaterMark: 8192,
		transform(data, encoding, callback) {
			callback(null, data);
		},
	}),
);
await writeUntilRead(
	"Transform pushing before its callback",
	new Transform({
		highWaterMark: 8192,
		transform(data, encoding, callback) {
			this.push(data);
			callback();
		},
	}),
);
await writeUntilRead(
	"Transform calling back later",
	new Transform({
		highWaterMark: 8192,
		transform(data, encoding, callback) {
			setImmediate(() => callback(null, data));
		},
	}),
);
await writeUntilRead(
	"readableHighWaterMark 0",
	new PassThrough({ readableHighWaterMark: 0 }),
);
await writeUntilRead(
	"objectMode",
	new PassThrough({ objectMode: true, highWaterMark: 2 }),
);

{
	// A transform that pushes nothing completes its writes even while the readable side is full.
	const filter = new Transform({
		highWaterMark: 4096,
		transform(data, encoding, callback) {
			callback();
		},
	});
	filter.push(chunk(0));
	const accepted = [];
	for (let i = 0; i < 3; i++) accepted.push(filter.write(chunk(i)));
	console.log(
		`filter: ${accepted.join(",")} w=${filter.writableLength} r=${filter.readableLength}`,
	);
}

{
	// end() lets later writes through, but 'finish' waits for the held write.
	const stream = new PassThrough({ highWaterMark: 4096 });
	const log = [];
	stream.on("finish", () => log.push("finish"));
	stream.write(chunk(1));
	stream.end(chunk(2));
	await tick();
	log.push(
		`ended: w=${stream.writableLength} r=${stream.readableLength} finished=${stream.writableFinished}`,
	);
	stream.read();
	await tick();
	log.push(
		`read: w=${stream.writableLength} r=${stream.readableLength} finished=${stream.writableFinished}`,
	);
	console.log(`end while held: ${log.join(", ")}`);
}

async function slowConsumer(usePipeline) {
	const total = 4 * 1024 * 1024;
	let produced = 0;
	let written = 0;
	let peak = 0;
	const source = new Readable({
		read() {
			if (produced >= total) {
				this.push(null);
				return;
			}
			produced += 16384;
			this.push(Buffer.alloc(16384));
		},
	});
	const sink = new Writable({
		highWaterMark: 16384,
		write(data, encoding, callback) {
			written += data.length;
			peak = Math.max(peak, produced - written);
			setImmediate(callback);
		},
	});
	const transform = new PassThrough();
	await new Promise((resolve, reject) => {
		if (usePipeline) {
			pipeline(source, transform, sink, (error) => (error ? reject(error) : resolve()));
		} else {
			source.pipe(transform).pipe(sink);
			sink.on("finish", resolve);
		}
	});
	const limit = 512 * 1024;
	console.log(
		`slow ${usePipeline ? "pipeline" : "pipe"}: written=${written} bounded=${peak <= limit}`,
	);
}

await slowConsumer(false);
await slowConsumer(true);

async function microtaskWriteOrdering() {
	const log = [];
	const sink = new Writable({
		highWaterMark: 1,
		write(data, encoding, callback) {
			log.push("write");
			queueMicrotask(() => {
				log.push("complete");
				callback();
				process.nextTick(() => log.push("nextTick after completion"));
			});
		},
	});
	const transform = new Transform({
		transform(data, encoding, callback) {
			callback(null, data.subarray(1));
		},
	});
	transform.on("data", (data) => log.push(`data ${data[0]}`));
	sink.on("drain", () => log.push("drain"));
	sink.on("finish", () => log.push("finish"));
	transform.pipe(sink);
	transform.write(Buffer.from([0, 7]), () => log.push("write callback"));
	queueMicrotask(() => log.push("following microtask"));
	await tick();
	const finished = new Promise((resolve) => sink.once("finish", resolve));
	transform.end();
	await finished;
	console.log("microtask write ordering", log.join(","));
}
await microtaskWriteOrdering();

async function replacedMicrotaskDuringDrain() {
	const enqueue = globalThis.queueMicrotask;
	const chunk = Buffer.alloc(8);
	let reads = 0;
	let bytes = 0;
	const observed = [];
	const source = new Readable({
		read() {
			this.push(reads++ < 8 ? chunk : null);
		},
	});
	const sink = new Writable({
		highWaterMark: 1,
		write(data, encoding, callback) {
			bytes += data.length;
			queueMicrotask(callback);
		},
	});
	sink.on("drain", () => {
		if (bytes !== 3 * chunk.length) return;
		globalThis.queueMicrotask = (callback) => {
			observed.push(bytes);
			enqueue(callback);
		};
	});
	try {
		await new Promise((resolve, reject) => {
			pipeline(source, new PassThrough(), sink, (error) =>
				error ? reject(error) : resolve(),
			);
		});
	} finally {
		globalThis.queueMicrotask = enqueue;
	}
	console.log("replacement microtask sees writes", bytes, observed.join(","));
}
await replacedMicrotaskDuringDrain();
