import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

const { Readable } = process.getBuiltinModule("node:stream");
const payload = Buffer.from('{"enabled":true,"count":2}');
const options = {
	read() {
		this.push(payload);
		this.push(null);
	},
};

async function run(scale) {
	const operations = 1024 * scale;
	let checksum = 0;
	for (let i = 0; i < operations; i++) {
		const stream = new Readable(options);
		let bytes = 0;
		await new Promise((resolve, reject) => {
			stream.on("data", (chunk) => {
				bytes += chunk.length;
			});
			stream.on("end", resolve);
			stream.on("error", reject);
		});
		if (bytes !== payload.length) throw new Error("Incomplete stream");
		checksum += bytes;
	}
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("node-readable-single-chunk", run);
