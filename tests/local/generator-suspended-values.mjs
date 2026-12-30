const show = (value) =>
	JSON.stringify(value, (_, each) =>
		Object.is(each, -0)
			? "-0"
			: typeof each === "number" && !Number.isFinite(each)
				? String(each)
				: each === undefined
					? "undefined"
					: each,
	);
const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return error?.name ?? error;
	}
};
const collect = (iterable) => {
	const seen = [];
	for (const each of iterable) seen.push(each);
	return seen;
};
const churn = () => {
	for (let i = 0; i < 2000; i++) ({ i });
};

function* two() {
	yield 1;
	yield 2;
}
function* counting(start, kept, closed) {
	let whole = 1;
	let half = start;
	let third = start / 3;
	let odd = NaN;
	const zero = -0;
	try {
		for (;;) {
			const sent = yield [whole, half, third, odd, zero, kept];
			if (sent === "bits")
				odd = new Float64Array(new BigUint64Array([0xfffbdeadbeef0000n]).buffer)[0];
			whole = (whole + 1) | 0;
			half += 0.5;
			third *= 2;
		}
	} finally {
		closed.push([whole, half, third, odd, zero, kept]);
	}
}
function* wide(object) {
	let a = 1;
	let b = object;
	let c = 2.5;
	let d = "x";
	let e = null;
	let f = -0;
	let g = object.name;
	let h = [1];
	let i = 1e300;
	let j = true;
	const k = {};
	for (let n = 0; n < 5; n++) {
		yield [a, b, c, d, e, f, g, h.length, i, j];
		a += c;
		h.push({ n });
		d += n;
		k[n] = { d };
		i /= 10;
		e = { e };
	}
	return [h, k, e];
}

const scenarios = {
	reusedSlots() {
		function* hold(object, optional) {
			const number = 1 / object.weight;
			let discarded = { unrelated: true };
			try {
				yield discarded;
				discarded = undefined;
				yield undefined;
				if (optional) yield object;
				yield number;
				return [number, object];
			} finally {
				object.closed = discarded === undefined;
			}
		}

		const object = { weight: -Infinity };
		const generator = hold(object, true);
		const observed = [generator.next(), generator.next()];
		churn();
		observed.push(generator.next(), generator.next(), generator.next());
		return [observed, collect(hold({ weight: 4 }, false)), object.closed];
	},
	numbers() {
		const closed = [];
		const generator = counting(2, { kept: true }, closed);
		const seen = [generator.next(), generator.next("bits")];
		churn();
		seen.push(
			generator.next(),
			generator.next(),
			generator.return("done"),
			generator.next(),
		);
		return [seen, closed];
	},
	thrownInto() {
		const closed = [];
		const generator = counting(2147483647, null, closed);
		generator.next();
		generator.next();
		return [
			attempt(() => generator.throw(new RangeError("out"))),
			generator.next(),
			closed,
		];
	},
	closed() {
		const closed = [];
		for (const [whole] of counting(1, "text", closed)) if (whole === 4) break;
		return closed;
	},
	manyValues() {
		const generator = wide({ name: "object" });
		const seen = [];
		for (;;) {
			const step = generator.next();
			seen.push(step);
			if (step.done) return seen;
			churn();
		}
	},
	reentered() {
		let running;
		function* self() {
			yield 1;
			yield attempt(() => running.next());
		}
		running = self();
		return [...running];
	},
	throwing() {
		const seen = [];
		function* fails() {
			yield 1;
			throw new RangeError("inside");
		}
		seen.push(
			attempt(() => {
				for (const each of fails()) seen.push(each);
			}),
		);
		return seen;
	},
	delegating() {
		function* inner() {
			const got = yield "a";
			try {
				yield got;
			} catch (error) {
				yield `caught ${error}`;
			}
			return "returned";
		}
		function* outer() {
			yield yield* inner();
			yield* [1, 2];
			yield* {
				[Symbol.iterator]() {
					let n = 0;
					return { next: (extra) => ({ done: n > 1, value: n++, extra }) };
				},
			};
		}
		const generator = outer();
		const steps = [generator.next("x"), generator.next("y"), generator.throw("t")];
		for (let i = 0; i < 8; i++) steps.push(generator.next(i));
		return [steps, collect(outer()), [...outer()]];
	},
	capturedDelegate() {
		const events = [];
		function* leaf() {
			try {
				yield "start";
				yield "captured";
			} catch (error) {
				yield error.message;
			} finally {
				events.push("finally");
			}
			return "end";
		}
		function* pass(inner) {
			return yield* inner;
		}
		const inner = leaf();
		const middle = pass(inner);
		const outer = pass(middle);
		const steps = [outer.next()];
		Object.defineProperty(inner, "next", {
			get() {
				throw new Error("next was read twice");
			},
		});
		steps.push(outer.next());
		steps.push(outer.throw(new Error("sent")));
		Object.defineProperty(inner, "return", {
			get() {
				events.push("late return");
				return function (value) {
					events.push(this === inner);
					return { done: true, value };
				};
			},
		});
		steps.push(outer.return("closed"));
		attempt(() => inner.throw(new Error("finish the still-suspended leaf")));
		return [steps, events];
	},
	delegatedResultGetters() {
		const calls = [];
		const forwarded = {
			get done() {
				calls.push("done");
				return false;
			},
			get value() {
				calls.push("value");
				churn();
				return { kept: 5 };
			},
		};
		const delegate = {
			[Symbol.iterator]() {
				let yielded = false;
				return {
					next() {
						if (yielded) return { done: true };
						yielded = true;
						return forwarded;
					},
				};
			},
		};
		function* outer() {
			yield* delegate;
		}
		function* nested() {
			yield* outer();
		}
		const identity = nested().next() === forwarded;
		const seen = collect(nested());
		return [identity, seen, calls];
	},
	ownNext() {
		const make = () => {
			const generator = two();
			generator.next = () => ({ done: true });
			return generator;
		};
		return [collect(make()), [...make()]];
	},
	ownIterator() {
		const make = () => {
			const generator = two();
			generator[Symbol.iterator] = () => [7].values();
			return generator;
		};
		return [collect(make()), [...make()]];
	},
	functionPrototype() {
		function* patched() {
			yield 1;
		}
		patched.prototype.next = () => ({ done: true });
		function* without() {
			yield 1;
		}
		without.prototype = null;
		function* replaced() {
			yield 1;
		}
		replaced.prototype = { __proto__: { [Symbol.iterator]: () => [8, 9].values() } };
		return [patched, without, replaced].map((make) => [collect(make()), [...make()]]);
	},
	changedPrototype() {
		const generator = two();
		Object.setPrototypeOf(generator, {
			__proto__: Object.getPrototypeOf(two.prototype),
			[Symbol.iterator]: () => ["own"].values(),
		});
		return collect(generator);
	},
	patchedNext() {
		const prototype = Object.getPrototypeOf(two.prototype);
		const { next } = prototype;
		try {
			prototype.next = function () {
				const step = next.call(this);
				return step.done ? step : { done: false, value: step.value + 100 };
			};
			return [collect(two()), [...two()]];
		} finally {
			prototype.next = next;
		}
	},
};

// Locked primordials refuse the patch itself.
const { patchedNext, ...unpatched } = scenarios;
const chosen = process.env.PATCH_PRIMORDIALS ? { patchedNext } : unpatched;
for (const [name, run] of Object.entries(chosen))
	console.log(`${name} ${show(attempt(run))}`);
