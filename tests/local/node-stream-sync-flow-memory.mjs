// Streams fresh 64 KiB buffers through flows that never return to the event loop
// between chunks, and reports how far resident memory grew during each one.
import { Readable } from "node:stream";

const TOTAL = 256 * 1024 * 1024;
const CHUNK = 64 * 1024;
const fresh = () => Buffer.alloc(CHUNK, 1);

function* generated() {
	for (let sent = 0; sent < TOTAL; sent += CHUNK) yield fresh();
}

function pushingReadable() {
	let sent = 0;
	return new Readable({
		read() {
			if (sent >= TOTAL) return this.push(null);
			sent += CHUNK;
			this.push(fresh());
		},
	});
}

const flows = {
	from(count, done) {
		Readable.from(generated())
			.on("data", (chunk) => count(chunk.length))
			.on("end", done);
	},
	read(count, done) {
		pushingReadable()
			.on("data", (chunk) => count(chunk.length))
			.on("end", done);
	},
	nextTick(count, done) {
		let sent = 0;
		const step = () => {
			if (sent >= TOTAL) return done();
			sent += CHUNK;
			process.nextTick((chunk) => {
				count(chunk.length);
				step();
			}, fresh());
		};
		step();
	},
};

function measure(flow) {
	return new Promise((resolve) => {
		const before = process.memoryUsage().rss;
		let peak = before;
		let received = 0;
		const count = (length) => {
			received += length;
			if (received % (16 * CHUNK) === 0) peak = Math.max(peak, process.memoryUsage().rss);
		};
		flow(count, () =>
			resolve({ received, grownMiB: Math.round((peak - before) / 1048576) }),
		);
	});
}

const results = {};
for (const [name, flow] of Object.entries(flows)) results[name] = await measure(flow);
console.log(JSON.stringify(results));
