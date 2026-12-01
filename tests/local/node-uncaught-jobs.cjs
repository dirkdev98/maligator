const { addAbortListener } = require("node:events");
const { Readable } = require("node:stream");

const mode = process.argv[2];
if (mode !== "fatal" && mode !== "top-level") {
	process.on("uncaughtException", (error, origin) => console.log(origin, error.message));
}

function throwFromCallback() {
	throw new Error(mode);
}

if (mode === "fatal" || mode === "stream") {
	const stream = new Readable({
		read() {
			this.push(Buffer.from("first"));
			this.push(Buffer.from("second"));
			this.push(null);
		},
	});
	stream.on("data", function onData(chunk) {
		console.log("data", chunk.toString());
		if (chunk.toString() === "first") {
			if (mode === "fatal") Promise.reject(new Error("pending rejection"));
			throw new Error("listener failure sentinel");
		}
	});
	stream.on("end", () => console.log("end"));
	stream.on("close", () => console.log("close"));
} else if (mode === "top-level") {
	queueMicrotask(throwFromCallback);
	throw new Error("script failure");
} else {
	if (mode === "nextTick") process.nextTick(throwFromCallback);
	if (mode === "microtask") queueMicrotask(throwFromCallback);
	if (mode === "abort") addAbortListener(AbortSignal.abort(), throwFromCallback);
	setImmediate(() => console.log("continued"));
}
