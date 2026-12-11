import { Duplex, PassThrough, Readable, Writable, pipeline } from "node:stream";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function track(name, stream) {
	stream.on("error", (error) => console.log(name, "error", error.name, error.code));
	stream.on("close", () =>
		console.log(name, "close", stream.destroyed, stream.errored?.name ?? null),
	);
}

async function iterateHalfOpenDuplex() {
	const duplex = new Duplex({
		read() {},
		write(chunk, encoding, callback) {
			callback();
		},
	});
	track("half-open duplex", duplex);
	duplex.push("a");
	duplex.push(null);
	for await (const chunk of duplex) console.log("chunk", String(chunk));
	console.log("after loop", duplex.destroyed, duplex.writable, duplex.writableEnded);
	await tick();
}

async function iterateFinishedDuplex() {
	const duplex = new Duplex({
		read() {},
		write(chunk, encoding, callback) {
			callback();
		},
	});
	track("finished duplex", duplex);
	duplex.end();
	duplex.push("b");
	duplex.push(null);
	for await (const chunk of duplex) console.log("chunk", String(chunk));
	await tick();
}

async function breakReadable() {
	const readable = Readable.from(["x", "y"]);
	track("readable", readable);
	for await (const chunk of readable) {
		console.log("chunk", chunk);
		break;
	}
	await tick();
}

async function pipelineHalfOpen() {
	const source = Readable.from(["p"]);
	const duplex = new Duplex({
		read() {},
		write(chunk, encoding, callback) {
			callback();
		},
		final(callback) {
			callback();
		},
	});
	track("pipeline duplex", duplex);
	duplex.push(null);
	await new Promise((resolve) =>
		pipeline(source, duplex, (error) => {
			console.log("pipeline done", error?.name ?? null);
			resolve();
		}),
	);
	await tick();
}

function sink(options = {}) {
	return new Writable({
		write(chunk, encoding, callback) {
			callback();
		},
		...options,
	});
}

async function lateWrites() {
	const log = [];
	const ended = sink();
	ended.on("error", (error) =>
		log.push(["ended error", error.code, error.message, ended.destroyed]),
	);
	ended.on("close", () => log.push(["ended close"]));
	ended.end();
	const endedResult = ended.write("x", (error) =>
		log.push(["ended callback", error?.code]),
	);
	log.push(["ended write", endedResult, ended.destroyed, ended.errored?.code ?? null]);

	const destroyed = sink();
	destroyed.on("error", (error) => log.push(["destroyed error", error.code]));
	destroyed.destroy();
	const destroyedResult = destroyed.write("x", (error) =>
		log.push(["destroyed callback", error?.code, error?.message]),
	);
	log.push(["destroyed write", destroyedResult, destroyed.errored]);

	const kept = sink({ autoDestroy: false });
	kept.on("error", (error) => log.push(["kept error", error.code, kept.destroyed]));
	kept.end();
	log.push(["kept write", kept.write("x"), kept.destroyed, kept.errored?.code ?? null]);

	const passThrough = new PassThrough();
	passThrough.end();
	passThrough.on("error", (error) => log.push(["passthrough error", error.code]));
	log.push(["passthrough write", passThrough.write("y")]);
	await tick();
	await tick();
	for (const entry of log) console.log(JSON.stringify(entry));
}

async function lateEnds() {
	const log = [];
	const finished = sink();
	finished.on("error", (error) => log.push(["finished error", error.code]));
	finished.end();
	await tick();
	finished.end((error) =>
		log.push(["finished end callback", error?.code, error?.message]),
	);

	const destroyed = sink();
	destroyed.on("error", (error) => log.push(["destroyed error", error.code]));
	destroyed.destroy();
	destroyed.end((error) => log.push(["destroyed end callback", error?.code]));

	const ending = sink();
	ending.on("error", (error) => log.push(["chunk error", error.code]));
	ending.end();
	ending.end("x", (error) => log.push(["chunk end callback", error?.code]));

	const twice = sink();
	twice.end(() => log.push(["first end callback"]));
	twice.end(() => log.push(["second end callback"]));
	await tick();
	await tick();
	for (const entry of log) console.log(JSON.stringify(entry));
}

await iterateHalfOpenDuplex();
await iterateFinishedDuplex();
await breakReadable();
await pipelineHalfOpen();
await lateWrites();
await lateEnds();
