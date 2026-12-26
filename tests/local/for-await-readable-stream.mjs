// for-await over a ReadableStream awaits each next() promise. Each section logs
// what a spec engine observes around that Await: microtask order against an
// independent chain, reads that wait for a later enqueue, next() or return() while
// a read is in flight, a Resolve that reads a patched `then`, PromiseResolve's
// constructor lookup during a pull, async context, early exits, errors, and reads
// started from inside a pull. Every loop starts after a suspension, where compiled
// code can bind its reads to the loop.
import { AsyncLocalStorage } from "node:async_hooks";

const log = [];
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

function ticker(label, count) {
	let chain = Promise.resolve();
	for (let i = 0; i < count; i++) chain = chain.then(() => log.push(`${label} ${i}`));
	return chain;
}

function counting(limit, options) {
	let sent = 0;
	return new ReadableStream(
		{
			pull(controller) {
				if (sent < limit) controller.enqueue(sent++);
				else controller.close();
			},
		},
		options,
	);
}

function controlled() {
	let controller;
	const stream = new ReadableStream({
		start(c) {
			controller = c;
		},
	});
	return { stream, controller };
}

async function interleaving() {
	await null;
	const ticks = ticker("tick", 12);
	for await (const value of counting(3)) log.push(`value ${value}`);
	log.push("loop done");
	await ticks;
}

async function waitsForChunks() {
	const { stream, controller } = controlled();
	const loop = (async () => {
		await null;
		for await (const value of stream) log.push(`value ${value}`);
		log.push("waits done");
	})();
	await turn();
	controller.enqueue("a");
	await turn();
	controller.enqueue("b");
	controller.close();
	await loop;
}

async function nextWhileReading() {
	const { stream, controller } = controlled();
	const iterator = stream.values();
	const loop = (async () => {
		await null;
		for await (const value of { [Symbol.asyncIterator]: () => iterator })
			log.push(`loop ${value}`);
		log.push("loop done");
	})();
	await turn();
	// The loop's read is in flight, so this read queues behind it.
	const extra = iterator
		.next()
		.then((result) => log.push(`extra ${JSON.stringify(result)}`));
	controller.enqueue("x");
	controller.enqueue("y");
	await turn();
	controller.enqueue("z");
	controller.enqueue("w");
	controller.close();
	await Promise.all([loop, extra]);
}

async function returnWhileReading() {
	const { stream, controller } = controlled();
	const iterator = stream.values();
	const loop = (async () => {
		await null;
		for await (const value of { [Symbol.asyncIterator]: () => iterator })
			log.push(`loop ${value}`);
		log.push("loop done");
	})();
	await turn();
	// The loop's read is in flight, so the cancel waits for it.
	const returned = iterator
		.return("stop")
		.then((result) =>
			log.push(`returned ${JSON.stringify(result)} locked ${stream.locked}`),
		);
	controller.enqueue("x");
	await Promise.all([loop, returned]);
}

async function breakCancels() {
	let cancelled;
	let sent = 0;
	const stream = new ReadableStream({
		pull(controller) {
			controller.enqueue(sent++);
		},
		cancel(reason) {
			log.push("cancel called");
			cancelled = reason;
		},
	});
	await null;
	for await (const value of stream) {
		log.push(`break value ${value}`);
		if (value === 1) break;
	}
	log.push(`cancelled with undefined ${cancelled === undefined} locked ${stream.locked}`);
}

async function preventCancel() {
	const stream = counting(4);
	await null;
	for await (const value of stream.values({ preventCancel: true })) {
		log.push(`kept value ${value}`);
		break;
	}
	const reader = stream.getReader();
	const { value, done } = await reader.read();
	log.push(`rest ${value} done ${done}`);
	reader.releaseLock();
}

async function erroredWhileReading() {
	const { stream, controller } = controlled();
	const loop = (async () => {
		await null;
		try {
			for await (const value of stream) log.push(`value ${value}`);
		} catch (error) {
			log.push(`caught ${error.message} locked ${stream.locked}`);
		}
	})();
	await turn();
	controller.enqueue("first");
	await turn();
	controller.error(new Error("source failed"));
	await loop;
}

async function patchedThenWhileReading() {
	const { stream, controller } = controlled();
	const loop = (async () => {
		await null;
		for await (const value of stream) log.push(`value ${JSON.stringify(value)}`);
	})();
	await turn();
	// The loop's read is already awaited when its result object is resolved.
	Object.prototype.then = function (resolve) {
		delete Object.prototype.then;
		log.push(`then on ${JSON.stringify(this)}`);
		resolve({ value: "replaced", done: false });
	};
	controller.enqueue("one");
	await turn();
	controller.close();
	await loop;
}

async function constructorReadAfterPull() {
	const descriptor = Object.getOwnPropertyDescriptor(Promise.prototype, "constructor");
	let patched = false;
	const stream = new ReadableStream(
		{
			pull(controller) {
				if (patched) return controller.close();
				patched = true;
				Object.defineProperty(Promise.prototype, "constructor", {
					configurable: true,
					get() {
						log.push("constructor read");
						Object.defineProperty(Promise.prototype, "constructor", descriptor);
						return Promise;
					},
				});
				controller.enqueue("patched");
			},
		},
		{ highWaterMark: 0 },
	);
	await null;
	for await (const value of stream) log.push(`value ${value}`);
}

const storage = new AsyncLocalStorage();

async function asyncContext() {
	await storage.run("loop", async () => {
		await null;
		for await (const value of counting(2))
			log.push(`value ${value} store ${storage.getStore()}`);
	});
	const { stream, controller } = controlled();
	const loop = (async () => {
		await null;
		for await (const value of stream)
			log.push(`value ${value} store ${storage.getStore()}`);
	})();
	await turn();
	storage.run("settler", () => controller.enqueue("c"));
	controller.close();
	await loop;
}

async function nestedNextFromPull() {
	let iterator;
	let sent = 0;
	const stream = new ReadableStream(
		{
			pull(controller) {
				controller.enqueue(sent++);
				if (sent === 2)
					iterator.next().then((result) => log.push(`nested ${JSON.stringify(result)}`));
			},
		},
		{ highWaterMark: 0 },
	);
	iterator = stream.values();
	await null;
	for await (const value of { [Symbol.asyncIterator]: () => iterator }) {
		log.push(`outer ${value}`);
		if (value >= 3) break;
	}
	log.push("nested done");
}

await interleaving();
await waitsForChunks();
await nextWhileReading();
await returnWhileReading();
await breakCancels();
await preventCancel();
await erroredWhileReading();
await asyncContext();
await nestedNextFromPull();
// Patching a watched intrinsic makes every later Await observable, so these go
// last, in an order the caller picks: the first runs while reads still bind.
const patching =
	process.env.PULL_PATCHES_FIRST === "1"
		? [constructorReadAfterPull, patchedThenWhileReading]
		: [patchedThenWhileReading, constructorReadAfterPull];
for (const section of patching) await section();
console.log(log.join("\n"));
