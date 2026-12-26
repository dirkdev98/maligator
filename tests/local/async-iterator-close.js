let passed = 0;

function ok(name, condition) {
	if (!condition) throw new Error("FAIL " + name);
	passed++;
}

function asyncIterator(returnDescriptor) {
	const iterator = {
		next() {
			return Promise.resolve({ value: 1, done: false });
		},
		[Symbol.asyncIterator]() {
			return this;
		},
	};
	if (returnDescriptor) Object.defineProperty(iterator, "return", returnDescriptor);
	return iterator;
}

async function asyncLoops(values, query) {
	let total = 0;
	for (const value of values) total += value;
	await 0;
	for (const [index, value] of values.entries()) total += index + value;
	const snapshot = Object.values({ first: 4, second: 8 });
	for (let i = 0; i < snapshot.length; i++) total += snapshot[i];
	let keys = "";
	for (const key in query) {
		keys += key;
		if (key === "a") {
			delete query.b;
			query.d = 4;
		}
	}
	await 0;
	for (let i = 0; i < values.length; i++) total += values[i];
	for (const value of values) {
		try {
			if (value === 2) throw value;
			total += value;
		} catch (error) {
			await 0;
			total += error * 10;
		}
	}
	const acrossAwait = Object.keys(query);
	await 0;
	return [total, keys, acrossAwait[0]];
}

async function indexedRequest(req) {
	let total = await 0;
	for (let i = 0; i < req.items.length; i++) total += req.items[i];
	await 0;
	return total;
}

function* generatorLoops(values) {
	let total = 0;
	for (const value of values) total += value;
	yield total;
	for (const [index, value] of values.entries()) total += index + value;
	yield total;
	for (const value of values) yield value;
	for (const value of values) yield* [value * 2];
	for (let i = values.length; i > 0; i--) total += values[i - 1];
	return total;
}

async function* asyncGeneratorLoops(values) {
	let total = 0;
	for (const value of values) total += value;
	yield total;
	for (const value of values) total += value;
	for await (const value of values) total += value;
	yield total;
	for (const value of values) total += value;
	return total;
}

function tracedIterable(events) {
	return {
		[Symbol.iterator]() {
			let value = 0;
			return {
				next() {
					events.push("step");
					return { value: ++value, done: value > 2 };
				},
				return() {
					events.push("close");
					return { done: true };
				},
			};
		},
	};
}

async function asyncExit(iterable, completion) {
	await 0;
	for (const value of iterable) {
		if (completion === "break") break;
		if (completion === "return") return value;
		throw value;
	}
	await 0;
	return "after";
}

async function asyncCloseAfterAwait(iterable) {
	for (const value of iterable) {
		try {
			return value;
		} finally {
			await 0;
		}
	}
}

function* generatorExit(iterable, completion) {
	yield "before";
	for (const value of iterable) {
		if (completion === "break") break;
		if (completion === "return") return value;
		if (completion === "throw") throw value;
	}
	yield "after";
}

async function traceResumableLoops() {
	const values = [1, 2, 3];
	const results = [await asyncLoops(values, { a: 1, b: 2, c: 3 })];
	let reads = 0;
	results.push(await indexedRequest({ items: values }));
	results.push(
		await indexedRequest({
			get items() {
				reads++;
				return values;
			},
		}),
		reads,
	);
	const generator = generatorLoops(values);
	let step;
	do {
		step = generator.next();
		results.push(step);
	} while (!step.done);
	const asyncGenerator = asyncGeneratorLoops(values);
	do {
		step = await asyncGenerator.next();
		results.push(step);
	} while (!step.done);
	for (const completion of ["break", "return", "throw"]) {
		const events = [];
		try {
			events.push(await asyncExit(tracedIterable(events), completion));
		} catch (error) {
			events.push("throw", error);
		}
		results.push(events);
	}
	const deferredClose = [];
	deferredClose.push(await asyncCloseAfterAwait(tracedIterable(deferredClose)));
	results.push(deferredClose);
	for (const completion of ["break", "return", "throw", "exhaust"]) {
		const events = [];
		const iterator = generatorExit(tracedIterable(events), completion);
		events.push(iterator.next());
		try {
			events.push(iterator.next());
		} catch (error) {
			events.push("throw", error);
		}
		events.push(iterator.return("outside the loop"));
		results.push(events);
	}
	console.log(JSON.stringify(results));
}

async function main() {
	{
		const events = [];
		const source = asyncIterator({
			value() {
				events.push("return");
				return {
					then(resolve) {
						events.push("then");
						Promise.resolve().then(() => {
							events.push("settled");
							resolve({ done: true });
						});
					},
				};
			},
			configurable: true,
		});
		for await (const value of source) {
			ok("break body", value === 1);
			break;
		}
		events.push("after");
		ok("break awaits thenable return", events.join(",") === "return,then,settled,after");
	}

	{
		let error;
		try {
			for await (const value of asyncIterator({ value: () => 1 })) break;
		} catch (caught) {
			error = caught;
		}
		ok("fulfilled primitive rejects", error instanceof TypeError);
	}

	{
		const closeError = { kind: "close rejection" };
		let error;
		let closes = 0;
		try {
			for await (const value of asyncIterator({
				value() {
					closes++;
					return Promise.reject(closeError);
				},
			}))
				break;
		} catch (caught) {
			error = caught;
		}
		ok("normal close rejection identity", error === closeError);
		ok("failed close is single shot", closes === 1);
	}

	{
		const getterError = { kind: "getter" };
		let error;
		try {
			for await (const value of asyncIterator({
				get() {
					throw getterError;
				},
			}))
				break;
		} catch (caught) {
			error = caught;
		}
		ok("normal getter failure identity", error === getterError);
	}

	{
		let missingValue;
		for await (const value of asyncIterator()) {
			missingValue = value;
			break;
		}
		let nullValue;
		for await (const value of asyncIterator({ value: null })) {
			nullValue = value;
			break;
		}
		ok("missing and null return are no-op", missingValue === 1 && nullValue === 1);
	}

	{
		const original = { kind: "original" };
		const events = [];
		let error;
		try {
			for await (const value of asyncIterator({
				value() {
					events.push("return");
					return {
						then(_resolve, reject) {
							Promise.resolve().then(() => {
								events.push("rejected");
								reject({ kind: "secondary" });
							});
						},
					};
				},
			}))
				throw original;
		} catch (caught) {
			error = caught;
			events.push("caught");
		}
		ok("throw wins over awaited close rejection", error === original);
		ok("throw waits for rejected close", events.join(",") === "return,rejected,caught");
	}

	{
		const original = { kind: "original getter" };
		let error;
		try {
			for await (const value of asyncIterator({
				get() {
					throw { kind: "secondary" };
				},
			})) {
				throw original;
			}
		} catch (caught) {
			error = caught;
		}
		ok("throw wins over getter failure", error === original);
	}

	{
		const events = [];
		const inner = asyncIterator({
			value() {
				return Promise.resolve().then(() => {
					events.push("inner");
					return {};
				});
			},
		});
		const outer = asyncIterator({
			value() {
				return Promise.resolve().then(() => {
					events.push("outer");
					return {};
				});
			},
		});
		outerLoop: for await (const outerValue of outer) {
			for await (const innerValue of inner) break outerLoop;
		}
		ok("nested cleanup is awaited inside out", events.join(",") === "inner,outer");
	}

	{
		const events = [];
		const source = asyncIterator({
			value() {
				return Promise.resolve().then(() => {
					events.push("closed");
					return {};
				});
			},
		});
		async function returnFromLoop() {
			for await (const value of source) return 17;
		}
		ok(
			"async return waits for close",
			(await returnFromLoop()) === 17 && events[0] === "closed",
		);
	}

	{
		const events = [];
		const source = asyncIterator({
			value() {
				return Promise.resolve().then(() => {
					events.push("closed");
					return {};
				});
			},
		});
		async function* generator() {
			for await (const value of source) yield value;
		}
		const iterator = generator();
		const first = await iterator.next();
		const returned = await iterator.return(23);
		ok(
			"async generator return closes and awaits",
			first.value === 1 && returned.value === 23 && events[0] === "closed",
		);
	}

	{
		const original = { retained: "original across close await" };
		let error;
		try {
			for await (const value of asyncIterator({
				value() {
					return Promise.resolve().then(() => {
						if (typeof __mal_collect_garbage === "function") {
							__mal_collect_garbage();
							__mal_collect_garbage();
						}
						return {};
					});
				},
			}))
				throw original;
		} catch (caught) {
			error = caught;
		}
		ok(
			"original throw is rooted across close await",
			error === original && error.retained.length === 27,
		);
	}

	ok("focused checks ran", passed === 14);
	await traceResumableLoops();
	console.log("async-iterator-close PASS " + passed + "/" + passed);
}

main();
