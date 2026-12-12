import { runAsyncRuntimeGapCase } from "./async-case-runner.mjs";

const { Readable, Writable, promises } = process.getBuiltinModule("node:stream");

async function iterate(source, consume) {
	for await (const chunk of source) consume(chunk);
}

function listen(source, consume) {
	return new Promise((resolve, reject) => {
		source.on("error", reject);
		source.on("end", resolve);
		source.on("data", consume);
	});
}

function pipe(source, consume, objectMode) {
	const sink = countingSink(consume, objectMode);
	return new Promise((resolve, reject) => {
		source.on("error", reject);
		sink.on("error", reject);
		sink.on("finish", resolve);
		source.pipe(sink);
	});
}

function pipeline(source, consume, objectMode) {
	return promises.pipeline(source, countingSink(consume, objectMode));
}

function countingSink(consume, objectMode) {
	return new Writable({
		objectMode,
		write(chunk, _encoding, done) {
			consume(chunk);
			done();
		},
	});
}

export function runReadableChunks(id, mode, size) {
	const objectMode = size === 0;
	const chunk = objectMode ? { length: 1 } : Buffer.alloc(size, 3);
	const drain = { iterate, listen, pipe, pipeline }[mode];
	return runAsyncRuntimeGapCase(id, async (scale) => {
		const operations = 4096 * scale;
		let remaining = operations;
		const source = new Readable({
			objectMode,
			// With one byte chunk of capacity, async iteration reads the same
			// number of chunks as the flowing consumers on every host.
			highWaterMark: objectMode ? 16 : chunk.length,
			read() {
				this.push(remaining-- > 0 ? chunk : null);
			},
		});
		let count = 0;
		let checksum = 0;
		await drain(
			source,
			(data) => {
				count++;
				checksum += data.length;
			},
			objectMode,
		);
		if (count !== operations || checksum !== operations * chunk.length) {
			throw new Error(`Incomplete stream: ${count} deliveries, checksum ${checksum}`);
		}
		return { operations, checksum };
	});
}
