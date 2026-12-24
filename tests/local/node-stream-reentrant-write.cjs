// A stream that writes to itself or ends itself while its own write is still running, as a
// parser does on a closing frame. `done` is the write's callback.
const { Duplex, PassThrough, Transform, Writable } = require("node:stream");

const endings = {
	endThenDone(stream, chunk, done) {
		stream.end();
		done();
	},
	doneThenEnd(stream, chunk, done) {
		done();
		stream.end();
	},
	endThenDoneLater(stream, chunk, done) {
		stream.end();
		setImmediate(done);
	},
	endWithChunk(stream, chunk, done) {
		if (String(chunk) === "first") stream.end("last");
		done();
	},
	writeThenDone(stream, chunk, done) {
		console.log(`  ${chunk}`);
		if (String(chunk) === "first") stream.write("again");
		done();
	},
	neverDone: (stream) => stream.end(),
};
const kinds = {
	writable: (end) => new Writable({ write: (chunk, encoding, done) => end(chunk, done) }),
	final: (end) =>
		new Writable({
			write: (chunk, encoding, done) => end(chunk, done),
			final(done) {
				console.log("  final");
				done();
			},
		}),
	duplex: (end) =>
		new Duplex({ read() {}, write: (chunk, encoding, done) => end(chunk, done) }),
	transform: (end) =>
		new Transform({
			transform: (chunk, encoding, done) => end(chunk, () => done(null, chunk)),
		}),
};
const settled = () => new Promise((done) => setTimeout(done, 5));

void (async () => {
	for (const [kind, create] of Object.entries(kinds))
		for (const [name, ending] of Object.entries(endings))
			for (const drive of ["write", "two writes", "write with a callback"]) {
				console.log(kind, name, drive);
				const stream = create((chunk, done) => ending(stream, chunk, done));
				for (const event of ["prefinish", "finish", "end", "close"])
					stream.on(event, () => console.log(`  ${event}`));
				stream.on("error", (error) => console.log(`  ${error.code}`));
				if (stream.readable) stream.resume();
				stream.write(
					"first",
					drive.endsWith("callback") ? () => console.log("  written") : undefined,
				);
				if (drive === "two writes") stream.write("second");
				await settled();
				console.log(
					`  finished=${stream.writableFinished} length=${stream.writableLength}`,
				);
			}
	for (const create of [
		() => new PassThrough(),
		() => new Transform({ transform: (chunk, encoding, done) => done(null, chunk) }),
	]) {
		const stream = create();
		console.log(`${stream.constructor.name} written to by its own reader`);
		stream.on("finish", () => console.log("  finish"));
		stream.on("data", (chunk) => {
			console.log(`  ${chunk}`);
			if (String(chunk) === "first") stream.write("again");
			else stream.end();
		});
		stream.write("first");
		await settled();
	}
})();
