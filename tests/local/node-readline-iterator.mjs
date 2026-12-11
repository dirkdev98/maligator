import { createInterface } from "node:readline";
import { PassThrough, Readable } from "node:stream";

async function breakKeepsInterfaceOpen() {
	const input = new PassThrough();
	const rl = createInterface({ input });
	rl.on("close", () => console.log("close event"));
	setImmediate(() => input.write("a\nb\nc\n"));
	for await (const line of rl) {
		console.log("line", line);
		if (line === "a") break;
	}
	console.log("closed after break", rl.closed, input.listenerCount("data"));
	console.log("same iterator", rl[Symbol.asyncIterator]() === rl[Symbol.asyncIterator]());
	const rest = [];
	for await (const line of rl) rest.push(line);
	console.log("second loop", rest);
	rl.on("line", (line) => console.log("listener line", line));
	input.write("d\n");
	await new Promise((r) => setImmediate(r));
	rl.close();
	console.log("closed", rl.closed);
}

async function returnValue() {
	const rl = createInterface({ input: Readable.from(["x\ny\n"]) });
	const it = rl[Symbol.asyncIterator]();
	console.log("first", await it.next());
	console.log("return", await it.return("ignored"));
	console.log("after return", await it.next(), await it.next());
	console.log("closed", rl.closed);
	rl.close();
}

async function closeEndsLoop() {
	const input = new PassThrough();
	const rl = createInterface({ input });
	setImmediate(() => {
		input.write("one\ntwo");
		input.end();
	});
	const lines = [];
	for await (const line of rl) lines.push(line);
	console.log("lines", lines, rl.closed);
}

async function inputErrorRejects() {
	const input = new PassThrough();
	const rl = createInterface({ input });
	setImmediate(() => {
		input.write("p\n");
		input.destroy(new Error("boom"));
	});
	try {
		for await (const line of rl) console.log("line", line);
		console.log("no error");
	} catch (error) {
		console.log("caught", error.message);
	}
	console.log("closed", rl.closed);
	rl.close();
}

async function throwMethod() {
	const rl = createInterface({ input: new PassThrough() });
	const it = rl[Symbol.asyncIterator]();
	try {
		it.throw("nope");
	} catch (error) {
		console.log("throw", error.code, error.message);
	}
	const pending = it.next();
	console.log("throw result", it.throw(new Error("injected")));
	try {
		await pending;
	} catch (error) {
		console.log("pending rejected", error.message);
	}
	console.log("after", await it.next());
	console.log("keys", Object.keys(it));
	rl.close();
}

async function highWaterMark() {
	const input = new PassThrough();
	const rl = createInterface({ input });
	const events = [];
	rl.on("pause", () => events.push("pause"));
	rl.on("resume", () => events.push("resume"));
	const it = rl[Symbol.asyncIterator]();
	input.write(Array.from({ length: 1030 }, (_, i) => `l${i}`).join("\n") + "\n");
	await new Promise((r) => setImmediate(r));
	console.log("events", events.join(","), rl.paused);
	let count = 0;
	while (count < 1030) {
		await it.next();
		count++;
	}
	console.log("drained", events.join(","), rl.paused);
	rl.close();
	console.log("final", await it.next());
}

await breakKeepsInterfaceOpen();
await returnValue();
await closeEndsLoop();
await inputErrorRejects();
await throwMethod();
await highWaterMark();
