const { Buffer } = require("node:buffer");
const { EventEmitter } = require("node:events");
const { statSync } = require("node:fs");
const net = require("node:net");
const { inspect } = require("node:util");

function unhandled() {
	new EventEmitter().emit("error", "boom");
}

function capture(fn) {
	try {
		fn();
	} catch (error) {
		return error;
	}
	throw new Error("expected an exception");
}

function describe(error, base) {
	const code = Object.getOwnPropertyDescriptor(error, "code");
	const lines = error.stack.split("\n");
	console.log(
		JSON.stringify([
			String(error),
			error.toString(),
			lines[0],
			inspect(error).split("\n")[0],
			lines.some((line) => line.includes("at capture ")),
			error.name,
			code.value,
			code.enumerable,
			code.writable,
			code.configurable,
			Object.keys(error),
			error instanceof base,
			error.constructor === base,
			Object.prototype.toString.call(error),
		]),
	);
}

if (process.argv[2] === "uncaught") {
	unhandled();
} else {
	const type = capture(() => new EventEmitter({ captureRejections: 1 }));
	const event = capture(unhandled);
	const port = capture(() => net.createServer().listen(-1));
	const missing = capture(() => statSync("maligator-fictional-missing-directory/entry"));
	const binding = capture(() => Buffer.alloc(1).hexWrite(null));
	describe(type, TypeError);
	describe(event, Error);
	describe(port, RangeError);
	describe(missing, Error);
	describe(binding, TypeError);

	const changed = capture(unhandled);
	changed.code = "replacement";
	changed.message = "changed";
	console.log(String(changed), changed.stack.split("\n")[0]);
	changed.message = "later";
	console.log(String(changed), changed.stack.split("\n")[0]);
	console.log(event.toString.call({ name: "Borrowed", message: "" }));
	console.log(
		Object.getPrototypeOf(changed) === Object.getPrototypeOf(event),
		Object.getPrototypeOf(port) ===
			Object.getPrototypeOf(capture(() => new EventEmitter().setMaxListeners(-1))),
	);

	Error.stackTraceLimit = 0;
	const limited = capture(unhandled);
	Error.stackTraceLimit = 10;
	console.log(limited.stack);
	const prepared = capture(unhandled);
	Error.prepareStackTrace = (error, sites) => [
		error.code,
		sites.some((site) => site.getFunctionName() === "unhandled"),
	];
	console.log(JSON.stringify(prepared.stack));
}
