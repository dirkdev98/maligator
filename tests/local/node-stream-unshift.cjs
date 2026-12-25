const { Duplex, PassThrough, Readable } = require("node:stream");

const later = () => new Promise((done) => setImmediate(done));
const source = (options) => new Readable({ read() {}, ...options });
const text = (chunk) => (chunk === null ? null : `${typeof chunk} ${String(chunk)}`);

const scenarios = {
	order() {
		const stream = source();
		stream.push("later");
		console.log(stream.unshift("first "), stream.unshift(Buffer.from("zeroth ")));
		console.log(
			stream.readableLength,
			text(stream.read(3)),
			text(stream.read()),
			stream.read(),
		);
	},
	inputs() {
		const stream = source();
		stream.unshift("616263", "hex");
		stream.unshift(new Uint8Array([49, 50]));
		stream.unshift("");
		console.log(Buffer.isBuffer(stream.read(1)), text(stream.read()));
	},
	capacity() {
		const stream = source({ highWaterMark: 4 });
		console.log(stream.unshift("abc"), stream.unshift("d"));
	},
	decoded() {
		const stream = source({ encoding: "utf8" });
		stream.push("é tail");
		stream.unshift(Buffer.from("c3a9", "hex").toString("latin1"), "latin1");
		console.log(text(stream.read()));
	},
	objects() {
		const stream = source({ objectMode: true });
		stream.push({ at: 2 });
		stream.unshift({ at: 1 });
		console.log(JSON.stringify([stream.read(), stream.read()]));
	},
	async afterSourceEnd() {
		const stream = source();
		stream.push("body");
		stream.push(null);
		console.log(stream.unshift("head "), text(stream.read()));
		stream.on("error", (error) => console.log(error.code, error.message));
		stream.on("end", () => console.log("end", stream.unshift("too late")));
		stream.resume();
		await later();
		await later();
	},
	async invalid() {
		const stream = source();
		stream.on("error", (error) => console.log(error.name, error.code, error.message));
		console.log(stream.unshift(5));
		await later();
		console.log(stream.destroyed, stream.unshift("x"));
	},
	async readable() {
		const stream = source();
		stream.on("readable", () => {
			for (let chunk = stream.read(); chunk !== null; chunk = stream.read())
				console.log("readable", text(chunk));
		});
		await later();
		stream.unshift("woken");
		await later();
	},
	async flowing() {
		const stream = source();
		const seen = [];
		stream.on("data", function headerThenBody(chunk) {
			seen.push(String(chunk));
			if (chunk.length <= 4) return;
			stream.pause();
			stream.unshift(chunk.subarray(4));
			seen.push(stream.readableLength);
		});
		await later();
		stream.push("head body");
		stream.removeAllListeners("data");
		stream.on("data", (chunk) => seen.push(`rest ${chunk}`));
		stream.resume();
		await later();
		stream.unshift("direct");
		seen.push("returned");
		await later();
		console.log(seen.join("|"));
	},
	async withoutDataListener() {
		const seen = [];
		const header = source();
		const body = new PassThrough();
		body.on("data", (chunk) => seen.push(`piped ${chunk}`));
		header.once("data", (chunk) => {
			header.unshift(chunk.subarray(1));
			header.pipe(body);
		});
		await later();
		header.push("Hrest");
		await later();
		for (const method of ["unshift", "push"]) {
			const stream = source();
			stream.resume();
			await later();
			stream[method](method);
			stream.on("data", (chunk) => seen.push(`listened ${chunk}`));
			await later();
		}
		console.log(seen.join("|"));
	},
	async bufferInDecodedText() {
		const mixed = () => {
			const stream = source();
			stream.setEncoding("utf8");
			stream.push("abc");
			stream.unshift(Buffer.from("Z"));
			return stream;
		};
		console.log(text(mixed().read()), text(mixed().read(3)), text(mixed().read(1)));
		const alone = source({ encoding: "utf8" });
		alone.unshift(Buffer.from("é"));
		console.log(alone.readableLength, text(alone.read()));
		const flowing = mixed();
		flowing.on("data", (chunk) => console.log("data", text(chunk)));
		await later();
	},
	async piped() {
		const from = new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() });
		const to = new PassThrough();
		from.push(" world");
		from.unshift("hello");
		from.push(null);
		let joined = "";
		for await (const chunk of from.pipe(to)) joined += chunk;
		console.log(joined);
	},
};

(async () => {
	for (const [name, run] of Object.entries(scenarios)) {
		console.log(`# ${name}`);
		await run();
	}
})();
