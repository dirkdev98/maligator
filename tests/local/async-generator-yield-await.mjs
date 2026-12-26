// `yield v` in an async generator is AsyncGeneratorYield(? Await(v)). Each section
// logs what a spec engine observes around that await: microtask order, thenables,
// rejections thrown at the yield, PromiseResolve's constructor lookup, requests
// queued meanwhile, and the Resolve of each iterator result.
const log = [];
const tick = (label) => Promise.resolve().then(() => log.push(label));
const settle = (label, promise) =>
	promise.then(
		(result) => log.push(`${label} ${JSON.stringify(result)}`),
		(error) => log.push(`${label} rejected ${error.message}`),
	);

async function* operands() {
	log.push("start");
	yield 1;
	log.push("after primitive");
	yield Promise.resolve(2);
	log.push("after promise");
	try {
		yield Promise.reject(new Error("rejected operand"));
		log.push("unreachable");
	} catch (error) {
		log.push(`caught ${error.message}`);
	}
	const sent = yield {
		then(resolve) {
			log.push("thenable then");
			resolve(3);
		},
	};
	log.push(`sent ${sent}`);
	yield;
	return "done";
}

async function queuedRequests() {
	const iterator = operands();
	const requests = [
		iterator.next(),
		iterator.next(),
		iterator.next(),
		iterator.next("x"),
		iterator.next("y"),
		iterator.next(),
		iterator.next(),
	];
	tick("tick a");
	requests.forEach((request, index) => settle(`next ${index}`, request));
	tick("tick b");
	await Promise.allSettled(requests);
}

async function* returnWhilePending(pending) {
	try {
		yield pending;
		log.push("resumed after late");
		yield "unreached";
	} finally {
		log.push("finally");
	}
}

async function returnQueuedDuringAwait() {
	let resolvePending;
	const pending = new Promise((resolve) => {
		resolvePending = resolve;
	});
	const iterator = returnWhilePending(pending);
	const first = iterator.next();
	const closed = iterator.return("closed");
	const after = iterator.next();
	const observed = [
		settle("pending next", first),
		settle("queued return", closed),
		settle("next after return", after),
	];
	resolvePending("late");
	await Promise.all(observed);
}

async function* throwingConstructor() {
	const promise = Promise.resolve("hidden");
	Object.defineProperty(promise, "constructor", {
		get() {
			log.push("constructor read");
			throw new Error("constructor getter");
		},
	});
	try {
		yield promise;
	} catch (error) {
		log.push(`caught ${error.message}`);
	}
	yield "after constructor";
}

async function promiseResolveThrows() {
	const iterator = throwingConstructor();
	const results = [iterator.next(), iterator.next()];
	results.forEach((result, index) => settle(`constructor next ${index}`, result));
	await Promise.allSettled(results);
}

async function* patchedThenTarget() {
	yield "patched";
	yield "restored";
}

async function iteratorResultResolve() {
	// Resolving a request promise with { value, done } reads its `then`.
	Object.prototype.then = function (resolve) {
		log.push(`then on ${JSON.stringify(this)}`);
		delete Object.prototype.then;
		resolve({ value: "replaced", done: false });
	};
	const iterator = patchedThenTarget();
	await Promise.all([
		settle("patched next", iterator.next()),
		settle("restored next", iterator.next()),
	]);
}

async function forAwaitThrowsBack() {
	async function* source() {
		try {
			yield Promise.reject(new Error("into for-await"));
		} catch (error) {
			log.push(`source caught ${error.message}`);
			yield "recovered";
		}
	}
	for await (const value of source()) log.push(`for-await ${value}`);
}

await queuedRequests();
await returnQueuedDuringAwait();
await promiseResolveThrows();
await iteratorResultResolve();
await forAwaitThrowsBack();
console.log(log.join("\n"));
