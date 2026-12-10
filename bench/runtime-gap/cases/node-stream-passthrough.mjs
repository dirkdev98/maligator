import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const { PassThrough, Readable, Writable, promises } =
	process.getBuiltinModule("node:stream");
const chunk = Buffer.alloc(64 * 1024);

function source(chunks) {
	let sent = 0;
	return new Readable({
		read() {
			this.push(sent++ < chunks ? chunk : null);
		},
	});
}

async function run(scale) {
	const operations = 4096 * scale;
	let checksum = 0;
	const sink = new Writable({
		write(data, encoding, callback) {
			checksum += data.length;
			callback();
		},
	});
	await promises.pipeline(source(operations), new PassThrough(), sink);
	if (checksum !== operations * chunk.length) throw new Error("Incomplete stream");
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("node-stream-passthrough", run);
