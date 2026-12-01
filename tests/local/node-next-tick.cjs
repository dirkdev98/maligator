const { lookup } = require("node:dns");

function schedulePair(label) {
	Promise.resolve().then(() => console.log(label, "micro"));
	process.nextTick(() => console.log(label, "tick"));
}

async function resume() {
	console.log("async start");
	await 0;
	console.log("await resumed");
	process.nextTick(() => console.log("tick from await"));
	await 0;
	console.log("second await");
}

switch (process.env.TICK_CASE) {
	case "nested":
		Promise.resolve().then(() => {
			console.log("promise");
			process.nextTick(() => console.log("tick from promise"));
			queueMicrotask(() => console.log("nested micro"));
		});
		process.nextTick(
			(first, second) => {
				console.log(first, second);
				queueMicrotask(() => console.log("micro from tick"));
				process.nextTick(() => console.log("nested tick"));
			},
			"first",
			"tick",
		);
		process.nextTick(function (value) {
			console.log("sibling tick", arguments.length, value);
		}, undefined);
		resume();
		break;
	case "throw":
		process.on("uncaughtException", (error) => console.log(error.message));
		schedulePair("script");
		throw new Error("handled");
	case "host":
		lookup("localhost", (error) => {
			if (error) throw error;
			schedulePair("io");
			setTimeout(() => {
				schedulePair("timer");
			}, 0);
			setTimeout(() => {
				console.log("second timer");
				setImmediate(() => schedulePair("immediate"));
				setImmediate(() => console.log("second immediate"));
			}, 0);
		});
		break;
	case "callbacks": {
		const { Writable } = require("node:stream");
		const { moveCursor } = require("node:readline");
		const { addAbortListener } = require("node:events");
		const stream = new Writable({
			write(chunk, encoding, done) {
				done();
			},
			final(done) {
				console.log("final");
				done();
			},
		});
		queueMicrotask(() => console.log("micro"));
		addAbortListener(AbortSignal.abort(), () => console.log("abort listener"));
		stream.write("x", () => console.log("write callback"));
		moveCursor(null, 0, 0, (error) => console.log("cursor", error));
		stream.on("finish", () => console.log("finish"));
		stream.end();
		const plain = new Writable({ write: (chunk, encoding, done) => done() });
		plain.write("x", () => console.log("plain write"));
		plain.end(() => console.log("plain end"));
		process.nextTick(() => console.log("sibling tick"));
		console.log("returned");
		break;
	}
	case "rejection":
		process.once("unhandledRejection", (reason) => {
			console.log("unhandled", reason);
			const later = Promise.reject("from listener");
			process.nextTick(() => later.catch((err) => console.log("caught", err)));
		});
		Promise.reject("first");
		queueMicrotask(() => {
			const pending = Promise.reject("from micro");
			process.nextTick(() => pending.catch((err) => console.log("caught", err)));
		});
		break;
}
