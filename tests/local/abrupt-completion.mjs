// Prints one JSON line per case: its name, what ran in order, and its result or error.
async function observe(name, run) {
	const log = [];
	const note = (entry, value) => {
		log.push(entry);
		return value;
	};
	let result;
	try {
		result = run(note);
		if (result instanceof Promise) result = await result;
	} catch (error) {
		result = `threw ${error instanceof Error ? error.name : String(error)}`;
	}
	// Late jobs of the case still belong to its log.
	for (let tick = 0; tick < 12; tick++) await null;
	console.log(JSON.stringify([name, log.join(","), result ?? null]));
}

/**
 * An iterable over 1 to `count` that logs its protocol. `close` runs inside `return`;
 * `lookup` runs when `return` is read and supplies it.
 */
function counting(note, { count = Infinity, tag = "", close = () => ({}), lookup } = {}) {
	return {
		[Symbol.iterator]() {
			let current = 0;
			return {
				next() {
					note(`next${tag}`);
					const step = ++current;
					return {
						get done() {
							return step > count;
						},
						get value() {
							return note(`value${tag}`, step);
						},
					};
				},
				get return() {
					if (lookup) return lookup();
					return () => {
						note(`close${tag}`);
						return close();
					};
				},
			};
		},
	};
}
function fail(value) {
	throw value;
}
const closing = (note) => ({ close: () => fail("close") });
const refusing = () => ({ lookup: () => fail("lookup") });

/** What a loop over a throwing `return` reports when `leave` ends its first pass. */
function caught(note, leave) {
	try {
		leave({
			[Symbol.iterator]: () => ({
				next: () => ({ value: 1, done: false }),
				return() {
					note("close");
					throw "close";
				},
			}),
		});
	} catch (error) {
		note(error);
	}
}
await observe("a throw from the body outlives a throwing close", (note) =>
	caught(note, (iterable) => {
		for (const _ of iterable) throw "body";
	}),
);
await observe("a break escapes as the error its close throws", (note) =>
	caught(note, (iterable) => {
		for (const _ of iterable) break;
	}),
);
await observe("a return escapes as the error its close throws", (note) =>
	caught(note, (iterable) => {
		for (const _ of iterable) return "returned";
	}),
);
await observe("a break escapes as the error its return getter throws", (note) => {
	for (const _ of counting(note, refusing())) break;
});
await observe("a throw from the body outlives a throwing return getter", (note) => {
	for (const _ of counting(note, refusing())) throw "body";
});
await observe("a close that returns a primitive fails a break", (note) => {
	for (const _ of counting(note, { close: () => 1 })) break;
});
await observe("a close that returns a primitive leaves the body's throw", (note) => {
	for (const _ of counting(note, { close: () => 1 })) throw "body";
});
await observe("an iterator that ends or fails is not closed", (note) => {
	for (const _ of counting(note, { count: 1 }));
	const broken = {
		[Symbol.iterator]: () => ({ next: () => fail("next"), return: () => note("close") }),
	};
	for (const _ of broken);
});

await observe("a continue to an outer label closes the inner iterator only", (note) => {
	outer: for (const _ of counting(note, { tag: "A", count: 2 }))
		for (const _ of counting(note, { tag: "B" })) continue outer;
});
await observe(
	"a break to an outer label closes both iterators from the inside",
	(note) => {
		outer: for (const _ of counting(note, { tag: "A" }))
			for (const _ of counting(note, { tag: "B" })) break outer;
		note("after");
	},
);
await observe("a failing inner close still closes the outer iterator", (note) => {
	outer: for (const _ of counting(note, { tag: "A" }))
		for (const _ of counting(note, { tag: "B", ...closing(note) })) break outer;
});
await observe("a break to a labelled block runs finally before the close", (note) => {
	block: {
		for (const _ of counting(note)) {
			try {
				break block;
			} finally {
				note("finally");
			}
		}
	}
});

await observe("finally replaces a return", () => {
	try {
		return "try";
	} finally {
		return "finally";
	}
});
await observe("finally that completes keeps the value returned before it ran", (note) => {
	let value = "before";
	try {
		return value;
	} finally {
		value = note("finally", "after");
	}
});
await observe("finally with break drops a throw", (note) => {
	do {
		try {
			throw "try";
		} finally {
			note("finally");
			break;
		}
	} while (true);
	return "after";
});
await observe(
	"finally with continue drops a return and keeps the iterator open",
	(note) => {
		for (const item of counting(note, { count: 2 })) {
			try {
				return item;
			} finally {
				continue;
			}
		}
		return "end";
	},
);
await observe("a throw in finally replaces the throw before it", () => {
	try {
		throw "try";
	} finally {
		throw "finally";
	}
});

await observe("a destructuring pattern closes an iterator it did not finish", (note) => {
	const [first] = counting(note);
	return first;
});
await observe("an elision steps the iterator without reading a value", (note) => {
	const [, second] = counting(note);
	return second;
});
await observe("an elision before a rest element reads no value", (note) => {
	const [, ...rest] = counting(note, { count: 3 });
	return rest;
});
await observe("an elision in an assignment pattern reads no value", (note) => {
	const target = {};
	[, target.second] = counting(note);
	return target.second;
});
await observe("an elision past the end does not close the finished iterator", (note) => {
	const [, , third = "default"] = counting(note, { count: 1 });
	return third;
});
await observe("an elision over an array still runs its getters", (note) => {
	const source = [1, 2];
	Object.defineProperty(source, 0, { get: () => note("get") });
	const [, second] = source;
	return second;
});
await observe("a failing assignment target closes the iterator", (note) => {
	const target = {
		set x(value) {
			fail("setter");
		},
	};
	[target.x] = counting(note);
});

/** Runs `run` while every regular expression converts through `convert`. */
function convertingExpressions(convert, run) {
	const { toString } = RegExp.prototype;
	RegExp.prototype.toString = convert;
	try {
		return run();
	} finally {
		RegExp.prototype.toString = toString;
	}
}
const stepping = (note, value) => ({
	[Symbol.iterator]: () => ({
		next: () => (note("next"), { value, done: false }),
		return: () => (note("return"), {}),
	}),
});
await observe("a default that converts a RegExp literal runs between two steps", (note) =>
	convertingExpressions(
		() => note("convert", "7"),
		() => {
			const [a = +/x/, b = +1] = stepping(note);
			return [a, b];
		},
	),
);
await observe("a default whose conversion throws closes the iterator once", (note) =>
	convertingExpressions(
		() => fail(note("convert", "convert")),
		() => {
			const [a = +/x/, b] = stepping(note);
			return [a, b];
		},
	),
);
await observe(
	"a default whose explicit conversion throws closes the iterator once",
	(note) =>
		convertingExpressions(
			() => fail(note("convert", "convert")),
			() => {
				const [a = Number(/x/), b] = stepping(note);
				return [a, b];
			},
		),
);
await observe("a supplied value converts no RegExp literal of a default", (note) =>
	convertingExpressions(
		() => note("convert", "7"),
		() => {
			const [a = +/x/, b] = stepping(note, 3);
			return [a, b];
		},
	),
);
/** `[a = +/x/, b]` from a generator, while `Symbol.toPrimitive` converts every regular expression. */
function convertedFromGenerator(note, convert) {
	const steps = function* () {
		try {
			note("first");
			yield;
			note("second");
			yield 2;
		} finally {
			note("finally");
		}
	};
	RegExp.prototype[Symbol.toPrimitive] = convert;
	try {
		const [a = +/x/, b] = steps();
		return [a, b];
	} finally {
		delete RegExp.prototype[Symbol.toPrimitive];
	}
}
await observe(
	"a default converts through Symbol.toPrimitive between two yields",
	(note) => convertedFromGenerator(note, (hint) => note(hint, 7)),
);
await observe(
	"a throwing Symbol.toPrimitive in a default ends the generator once",
	(note) => convertedFromGenerator(note, (hint) => fail(note(hint, "convert"))),
);
const helper = (source) => source[Symbol.iterator]();
await observe("drop steps over items without reading them", (note) =>
	Iterator.prototype.drop.call(helper(counting(note, { count: 3 })), 2).toArray(),
);
await observe("a strict zip checks its longer inputs without reading them", (note) =>
	Iterator.zip([[], counting(note)], { mode: "strict" }).next(),
);
await observe("take closes its source once when it is done", (note) =>
	Iterator.prototype.take.call(helper(counting(note)), 1).toArray(),
);
await observe("a throwing mapper closes its source once", (note) =>
	Iterator.prototype.map.call(helper(counting(note)), () => fail("mapper")).next(),
);
await observe("a wrapped iterator forwards return and keeps no state", (note) => {
	const wrapped = Iterator.from({
		next: () => note("next", { done: false, value: 1 }),
		return: () => note("close", { closed: true }),
	});
	const closed = wrapped.return();
	return [closed, wrapped.next(), Object.prototype.toString.call(wrapped)];
});
await observe("a wrapped iterator steps again after a throw", (note) => {
	let calls = 0;
	const wrapped = Iterator.from({
		next() {
			note("next");
			if (calls++ === 0) throw "first";
			return { done: false, value: calls };
		},
	});
	try {
		for (const _ of wrapped);
	} catch (error) {
		note(error);
	}
	return wrapped.next().value;
});
await observe("a wrapped iterator can be re-entered where a helper cannot", (note) => {
	const reenter = (make) => {
		let depth = 0;
		const iterator = make({
			next: () => (depth++ === 0 ? iterator.next() : { done: false, value: depth }),
		});
		return iterator;
	};
	note(reenter((source) => Iterator.from(source)).next().value);
	return reenter((source) => Iterator.prototype.map.call(source, (x) => x)).next();
});
await observe("a wrapped iterator and a helper reject each other's methods", () => {
	const wrapped = Iterator.from({ next() {} });
	const mapped = [].values().map((x) => x);
	return [
		[wrapped.next, mapped],
		[wrapped.return, mapped],
		[mapped.next, wrapped],
		[mapped.return, wrapped],
	].map(([method, receiver]) => {
		try {
			return method.call(receiver);
		} catch (error) {
			return error.name;
		}
	});
});

await observe("a generator's return runs its cleanup once", (note) => {
	function* body() {
		try {
			yield 1;
			note("resumed");
		} finally {
			note("cleanup");
		}
	}
	const generator = body();
	generator.next();
	return [generator.return("a"), generator.return("b"), generator.next()];
});
await observe("a generator that yields in cleanup finishes its return later", (note) => {
	function* body() {
		try {
			yield 1;
		} finally {
			note("cleanup");
			yield 2;
			note("resumed");
		}
	}
	const generator = body();
	generator.next();
	return [generator.return("returned"), generator.next("ignored"), generator.next()];
});
await observe("a generator that never started runs no cleanup", (note) => {
	function* body() {
		try {
			yield 1;
		} finally {
			note("cleanup");
		}
	}
	return body().return("returned");
});
await observe("a generator rejects a resume from its own cleanup", (note) => {
	const generator = (function* () {
		try {
			yield 1;
		} finally {
			try {
				generator.next();
			} catch (error) {
				note(error.name);
			}
		}
	})();
	generator.next();
	return generator.return("returned");
});
await observe("yield* passes a return to its iterator and closes it once", (note) => {
	const generator = (function* () {
		try {
			yield* counting(note, { close: () => ({ done: true, value: "inner" }) });
		} finally {
			note("cleanup");
		}
	})();
	generator.next();
	return generator.return("outer");
});
await observe(
	"yield* closes an iterator without throw and reports a TypeError",
	(note) => {
		const generator = (function* () {
			yield* counting(note);
		})();
		generator.next();
		return generator.throw("thrown");
	},
);
await observe("cancelling a generator keeps the closures of its body alive", (note) => {
	function* body() {
		for (let index = 0; ; index++) {
			const held = { index };
			try {
				yield () => note(`read ${held.index}`, ++held.index);
			} finally {
				note(`cleanup ${held.index}`);
			}
		}
	}
	const generator = body();
	const first = generator.next().value;
	const second = generator.next().value;
	first();
	second();
	generator.return();
	return [first(), second()];
});

/** The sync iterable's async counterpart. */
function countingAsync(note, { close = () => ({}) } = {}) {
	let current = 0;
	return {
		[Symbol.asyncIterator]: () => ({
			next: async () => note("next", { done: false, value: ++current }),
			async return() {
				note("close");
				return close();
			},
		}),
	};
}
await observe("for await closes once after a break", async (note) => {
	for await (const item of countingAsync(note)) {
		note(item);
		break;
	}
	note("after");
});
await observe("for await keeps the body's throw over a rejected close", async (note) => {
	for await (const _ of countingAsync(note, { close: () => fail("close") })) throw "body";
});
await observe("for await reports a rejected close after a break", async (note) => {
	for await (const _ of countingAsync(note, { close: () => fail("close") })) break;
});
await observe("for await closes a synchronous iterator once", async (note) => {
	for await (const _ of counting(note)) break;
});
const race = async (note, contender) => {
	const jobs = (async () => {
		for (let tick = 1; tick <= 8; tick++) {
			await null;
			note(tick);
		}
	})();
	await contender();
	note("left");
	await jobs;
};
await observe("a synchronous iterator without return adds no job to leaving it", (note) =>
	race(note, async () => {
		const iterator = (async function* () {
			yield* { [Symbol.iterator]: () => ({ next: () => ({ done: false, value: 1 }) }) };
		})();
		await iterator.next();
		note("suspended");
		await iterator.return();
	}),
);
await observe(
	"an async generator suspended in cleanup finishes in order",
	async (note) => {
		const generator = (async function* () {
			try {
				yield 1;
			} finally {
				note("cleanup");
				await null;
				note("resumed");
				yield 2;
				note("finished");
			}
		})();
		await generator.next();
		const steps = await Promise.all([
			generator.return("returned").then((step) => note("first", step)),
			generator.next().then((step) => note("second", step)),
			generator.return("late").then((step) => note("third", step)),
		]);
		return steps;
	},
);
await observe(
	"an async generator's return awaits its value and can fail into the body",
	async (note) => {
		const generator = (async function* () {
			try {
				yield 1;
			} catch (error) {
				note(`caught ${error}`);
				return "recovered";
			} finally {
				note("cleanup");
			}
		})();
		await generator.next();
		return generator.return(Promise.reject("rejected"));
	},
);
await observe(
	"cancelling an async generator keeps the closures of its body alive",
	async (note) => {
		const generator = (async function* () {
			const held = { reads: 0 };
			try {
				yield () => ++held.reads;
			} finally {
				await null;
				note(`cleanup ${held.reads}`);
			}
		})();
		const { value: read } = await generator.next();
		read();
		await generator.return();
		return read();
	},
);

await observe(
	"a thenable is looked up now, called in a job and settles once",
	async (note) => {
		const thenable = {
			get then() {
				note("lookup");
				return (resolve, reject) => {
					note("call");
					resolve(3);
					reject(4);
					throw 5;
				};
			},
		};
		Promise.resolve(thenable).then((value) => note(value));
		note("sync");
		Promise.resolve().then(() => note("job"));
		await Promise.resolve().then(() => {});
	},
);
await observe("a throwing then getter rejects without a job", async (note) => {
	const thenable = {
		get then() {
			note("lookup");
			throw "getter";
		},
	};
	Promise.resolve(thenable).then(
		() => note("fulfilled"),
		(error) => note(error),
	);
	note("sync");
	await Promise.resolve().then(() => note("job"));
});
await observe(
	"a thenable that rejects first ignores its later fulfillment",
	(note) =>
		new Promise((resolve) =>
			resolve({
				then(fulfill, reject) {
					note("call");
					reject("first");
					fulfill("second");
				},
			}),
		),
);
await observe("a thenable that throws before it settles rejects", () =>
	Promise.resolve({ then: () => fail("thrown") }),
);
await observe(
	"a thenable that resolves with a pending thenable stays locked in",
	(note) => {
		let release;
		const inner = { then: (fulfill) => note("inner", (release = fulfill)) };
		const outer = Promise.resolve({
			then(fulfill) {
				fulfill(inner);
				fulfill("late");
			},
		});
		setTimeout(() => {
			release("released");
			release("again");
		});
		return outer;
	},
);
await observe("await calls a thenable once in a job", async (note) => {
	Promise.resolve().then(() => note("job"));
	const value = await { then: (fulfill) => note("call", fulfill("value")) };
	return value;
});
await observe("a combinator closes its input once when resolve throws", (note) => {
	class Refusing extends Promise {
		static resolve() {
			throw "resolve";
		}
	}
	return Refusing.all(counting(note)).then(undefined, (error) => `rejected ${error}`);
});
function emptyPromiseAny(note, throwsAgain) {
	const firstThrow = {};
	const secondThrow = {};
	let constructed;
	let calls = 0;
	function Result(executor) {
		constructed = this;
		executor(
			() => {},
			(error) => {
				if (++calls === 1) {
					note(error instanceof AggregateError && error.errors.length === 0);
					throw firstThrow;
				}
				note(error === firstThrow);
				if (throwsAgain) throw secondThrow;
			},
		);
	}
	Result.resolve = (value) => value;
	try {
		return Promise.any.call(Result, counting(note, { count: 0 })) === constructed
			? "returned capability"
			: "returned another value";
	} catch (error) {
		return error === secondThrow ? "propagated second throw" : "threw another value";
	}
}
await observe(
	"Promise.any returns its capability when the second reject returns",
	(note) => emptyPromiseAny(note, false),
);
await observe("Promise.any propagates a throw from its second reject", (note) =>
	emptyPromiseAny(note, true),
);
await observe("a promise callback that throws runs once", async (note) => {
	const attempt = Promise.resolve().then(() => fail(note("callback", "thrown")));
	const outcomes = await Promise.allSettled([
		attempt,
		attempt.finally(() => note("finally")),
	]);
	return outcomes.map((outcome) => outcome.reason);
});
await observe(
	"promise finally rejects a non-constructor species before reading then",
	(note) =>
		Promise.prototype.finally.call(
			{
				constructor: { [Symbol.species]: () => {} },
				get then() {
					return note("read then", () => {});
				},
			},
			() => {},
		),
);
await observe(
	"promise finally preserves the original settlement after adopting the callback result",
	async (note) => {
		class Species extends Promise {
			static get resolve() {
				throw note("static resolve", "unexpected resolve lookup");
			}
		}
		class Input extends Promise {
			static get [Symbol.species]() {
				return Species;
			}
		}
		const fulfilled = new Input((resolve) => resolve("original fulfillment"));
		const rejected = new Input((_, reject) => reject("original rejection"));
		return Promise.allSettled([
			fulfilled.finally(() => note("fulfilled callback", 1)),
			rejected.finally(() => note("rejected callback", 2)),
			fulfilled.finally(() => fail("callback failure")),
			fulfilled.finally(() => ({
				then: (_, reject) => reject(note("thenable", "thenable rejection")),
			})),
			fulfilled.finally({}),
		]);
	},
);
await observe("promise finally uses its species to adopt the callback value", (note) => {
	function Species(executor) {
		executor(
			(value) => note(["resolve", value].join(" ")),
			() => {},
		);
		return {
			then(restore) {
				return restore();
			},
		};
	}
	return Promise.prototype.finally.call(
		{
			constructor: { [Symbol.species]: Species },
			then: (finish) => finish("original"),
		},
		() => "callback value",
	);
});

/** The lines of the innermost `count` frames of `error`, counted from where `origin` was made. */
function lines(error, origin, count = 2) {
	const read = ({ stack }) =>
		[...stack.matchAll(/abrupt-completion\.mjs:(\d+):\d+/g)].map((match) =>
			Number(match[1]),
		);
	const [start] = read(origin);
	return read(error)
		.slice(0, count)
		.map((line) => line - start);
}
await observe("an error from next names its line and the loop's", () => {
	const origin = new Error();
	const next = () => {
		throw new Error("next");
	};
	try {
		for (const _ of { [Symbol.iterator]: () => ({ next }) });
	} catch (error) {
		return lines(error, origin);
	}
});
await observe("an error from a value getter names its line and the pattern's", () => {
	const origin = new Error();
	const step = {
		get value() {
			throw new Error("value");
		},
	};
	try {
		const [_] = { [Symbol.iterator]: () => ({ next: () => step }) };
	} catch (error) {
		return lines(error, origin);
	}
});
await observe("an error rethrown by finally keeps the line it came from", (note) => {
	const origin = new Error();
	try {
		for (const _ of counting(note)) {
			try {
				throw new Error("body");
			} finally {
				note("finally");
			}
		}
	} catch (error) {
		return lines(error, origin, 1);
	}
});
await observe("an error after a yield in cleanup names its line and the resume's", () => {
	const origin = new Error();
	const generator = (function* () {
		try {
			yield 1;
		} finally {
			yield 2;
			throw new Error("cleanup");
		}
	})();
	generator.next();
	generator.return();
	try {
		generator.next();
	} catch (error) {
		return lines(error, origin);
	}
});
await observe("an error after an await in cleanup names its line", async () => {
	const origin = new Error();
	const generator = (async function* () {
		try {
			yield 1;
		} finally {
			await null;
			throw new Error("cleanup");
		}
	})();
	await generator.next();
	try {
		await generator.return();
	} catch (error) {
		return lines(error, origin, 1);
	}
});
