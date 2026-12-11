// for-await over a node:stream Readable awaits each next() promise. Each section
// logs what Node observes around that Await: microtask order against an
// independent chain, a chunk whose `then` throws, a Resolve that reads a patched `then`,
// PromiseResolve's constructor lookup after a read, and async context. Every loop
// starts after a suspension, where compiled code can bind its requests to the loop.
import { AsyncLocalStorage } from "node:async_hooks";
import { Readable } from "node:stream";

const log = [];

function ticker(label, count) {
	let chain = Promise.resolve();
	for (let i = 0; i < count; i++) chain = chain.then(() => log.push(`${label} ${i}`));
	return chain;
}

function counting(limit, onRead) {
	let sent = 0;
	return new Readable({
		objectMode: true,
		read() {
			onRead?.(sent);
			this.push(sent < limit ? sent++ : null);
		},
	});
}

async function interleaving() {
	await null;
	const ticks = ticker("tick", 10);
	for await (const value of counting(3)) log.push(`value ${value}`);
	log.push("loop done");
	await ticks;
}

async function thenGetterThrows() {
	let sent = 0;
	const stream = new Readable({
		objectMode: true,
		read() {
			if (sent++ < 1) this.push("plain");
			else
				this.push({
					get then() {
						throw new Error("then failed");
					},
				});
		},
	});
	await null;
	try {
		for await (const value of stream) log.push(`value ${value}`);
	} catch (error) {
		log.push(`caught ${error.message}`);
	}
}

const storage = new AsyncLocalStorage();

async function asyncContext() {
	await storage.run("loop", async () => {
		await null;
		for await (const value of counting(2))
			log.push(`value ${value} store ${storage.getStore()}`);
	});
	await null;
	for await (const value of counting(1))
		log.push(`value ${value} store ${storage.getStore()}`);
}

async function patchedThen() {
	// Chunks without a prototype don't see the patched `then`; their results do.
	let sent = 0;
	const stream = new Readable({
		objectMode: true,
		read() {
			this.push(sent < 3 ? Object.assign(Object.create(null), { n: sent++ }) : null);
		},
	});
	await null;
	for await (const value of stream) {
		log.push(`value ${value.n ?? JSON.stringify(value)}`);
		if (value.n !== 0) continue;
		// The next request is bound when its result object is resolved.
		Object.prototype.then = function (resolve) {
			delete Object.prototype.then;
			log.push(`then on ${JSON.stringify(this)}`);
			resolve({ value: "replaced", done: false });
		};
	}
}

async function constructorReadAfterRead() {
	const descriptor = Object.getOwnPropertyDescriptor(Promise.prototype, "constructor");
	const stream = counting(2, (sent) => {
		if (sent !== 1) return;
		Object.defineProperty(Promise.prototype, "constructor", {
			configurable: true,
			get() {
				log.push("constructor read");
				Object.defineProperty(Promise.prototype, "constructor", descriptor);
				return Promise;
			},
		});
	});
	await null;
	for await (const value of stream) log.push(`value ${value}`);
}

await interleaving();
await thenGetterThrows();
await asyncContext();
// Patching a watched intrinsic makes every later Await observable, so these go
// last, in an order the caller picks: the first runs while requests still bind.
const patching =
	process.env.READ_PATCHES_FIRST === "1"
		? [constructorReadAfterRead, patchedThen]
		: [patchedThen, constructorReadAfterRead];
for (const section of patching) await section();
console.log(log.join("\n"));
