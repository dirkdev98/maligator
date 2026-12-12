// for-await over an async generator awaits each next() request's Promise. Each
// section logs what a spec engine observes around that Await: microtask order
// against an independent chain, requests settled while next() still runs the
// body, a Resolve that reads a patched `then`, PromiseResolve's constructor
// lookup, async context, early exits, nesting, and requests queued meanwhile.
import { AsyncLocalStorage } from "node:async_hooks";

const log = [];
function ticker(label, count) {
	let chain = Promise.resolve();
	for (let i = 0; i < count; i++) chain = chain.then(() => log.push(`${label} ${i}`));
	return chain;
}

async function* counter(limit) {
	for (let i = 0; i < limit; i++) yield i;
}

async function interleaving() {
	const ticks = ticker("tick", 8);
	for await (const value of counter(3)) log.push(`value ${value}`);
	log.push("loop done");
	await ticks;
}

async function* payloadWithThenGetter() {
	yield {
		get then() {
			log.push("payload then read");
			return undefined;
		},
		label: "payload",
	};
	yield undefined;
}

async function consumesAwaitedPayload() {
	for await (const value of payloadWithThenGetter()) {
		await null;
		log.push(`payload ${value?.label}`);
	}
}

async function* throwsAfterYield() {
	yield "before";
	throw new Error("thrown while next() runs");
}

async function settledDuringNext() {
	const ticks = ticker("tick", 4);
	try {
		for await (const value of throwsAfterYield()) log.push(`value ${value}`);
	} catch (error) {
		log.push(`caught ${error.message}`);
	}
	const finished = counter(0);
	await finished.next();
	for await (const value of finished) log.push(`unreachable ${value}`);
	log.push("completed generator done");
	await ticks;
}

async function* slowYields() {
	yield new Promise((resolve) => setTimeout(() => resolve("first"), 1));
	yield new Promise((resolve) => setTimeout(() => resolve("second"), 1));
}

async function patchedThenAfterNext() {
	let patched = false;
	for await (const value of slowYields()) {
		log.push(`value ${JSON.stringify(value)}`);
		if (patched) continue;
		patched = true;
		// The next request is already awaited when its result object is resolved.
		setTimeout(() => {
			Object.prototype.then = function (resolve) {
				delete Object.prototype.then;
				log.push(`then on ${JSON.stringify(this)}`);
				resolve({ value: "replaced", done: false });
			};
		}, 0);
	}
}

async function* patchesConstructor() {
	const descriptor = Object.getOwnPropertyDescriptor(Promise.prototype, "constructor");
	Object.defineProperty(Promise.prototype, "constructor", {
		configurable: true,
		get() {
			log.push("constructor read");
			Object.defineProperty(Promise.prototype, "constructor", descriptor);
			return Promise;
		},
	});
	await null;
	yield "after constructor";
}

async function constructorReadByAwait() {
	for await (const value of patchesConstructor()) log.push(`value ${value}`);
}

const storage = new AsyncLocalStorage();

async function* entersContext() {
	yield 1;
	await null;
	storage.enterWith("generator");
	yield 2;
	log.push(`generator store ${storage.getStore()}`);
}

async function asyncContext() {
	for await (const value of entersContext())
		log.push(`value ${value} store ${storage.getStore()}`);
	await storage.run("loop", async () => {
		for await (const value of counter(2))
			log.push(`value ${value} store ${storage.getStore()}`);
	});
}

async function* closable(label) {
	try {
		yield `${label} 1`;
		yield `${label} 2`;
	} finally {
		log.push(`${label} finally`);
	}
}

async function earlyExits() {
	for await (const value of closable("break")) {
		log.push(`value ${value}`);
		break;
	}
	try {
		for await (const value of closable("throw")) {
			log.push(`value ${value}`);
			throw new Error("from loop body");
		}
	} catch (error) {
		log.push(`caught ${error.message}`);
	}
}

async function* outer() {
	for await (const value of counter(2)) yield `outer ${value}`;
	yield* closable("delegate");
}

async function nested() {
	for await (const value of outer()) log.push(`value ${value}`);
}

async function* shared() {
	for (let i = 0; i < 4; i++) {
		await null;
		yield i;
	}
}

async function queuedBehindLoop() {
	const iterator = shared();
	const extra = [];
	for await (const value of { [Symbol.asyncIterator]: () => iterator }) {
		log.push(`loop ${value}`);
		if (extra.length === 0) extra.push(iterator.next(), iterator.next());
	}
	for (const result of await Promise.all(extra))
		log.push(`extra ${JSON.stringify(result)}`);
}

async function queuedBehindPendingNext() {
	const gate = Promise.withResolvers();
	const pending = Promise.withResolvers();
	async function* values() {
		yield "first";
		pending.resolve();
		yield gate.promise;
		yield "public";
		yield "last";
	}
	const iterator = values();
	const loop = (async () => {
		for await (const value of iterator) log.push(`pending loop ${value}`);
	})();
	await pending.promise;
	const extra = iterator.next();
	gate.resolve("second");
	log.push(`pending extra ${JSON.stringify(await extra)}`);
	await loop;
}

await interleaving();
await consumesAwaitedPayload();
await settledDuringNext();
await earlyExits();
await nested();
await queuedBehindLoop();
await queuedBehindPendingNext();
await patchedThenAfterNext();
await constructorReadByAwait();
await asyncContext();
console.log(log.join("\n"));
