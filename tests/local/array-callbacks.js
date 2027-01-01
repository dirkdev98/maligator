// Every Array method that takes a callback, over the inputs that tell one iteration from
// another. Prints what each case returns or throws and the effects it had, in order.
"use strict";

import { notesReceiver } from "./array-callbacks-sloppy.cjs";

const collect = globalThis.gc ?? (() => {});
let effects = [];
const note = (...parts) => effects.push(parts.map(show).join(" "));

function show(value) {
	if (typeof value === "string") return value;
	if (Object.is(value, -0)) return "-0";
	if (typeof value === "function") return `function ${value.name}`;
	if (Array.isArray(value)) {
		const parts = [];
		for (let at = 0; at < value.length; at++)
			parts.push(Object.hasOwn(value, at) ? show(value[at]) : "hole");
		const kind = value.constructor === Array ? "" : (value.constructor?.name ?? "none");
		return `${kind}[${parts}]`;
	}
	if (value instanceof Error) return `${value.name}: ${value.message}`;
	if (typeof value === "object" && value !== null) return JSON.stringify(value);
	return String(value);
}

function report(name, run) {
	effects = [];
	let result;
	try {
		result = show(run());
	} catch (error) {
		result = `throws ${error instanceof Error ? error.name : show(error)}`;
	}
	console.log(
		`${name} = ${result}${effects.length ? ` after ${effects.join("; ")}` : ""}`,
	);
}

const LOOPS = ["map", "filter", "forEach", "some", "every", "flatMap"];
const FINDS = ["find", "findIndex", "findLast", "findLastIndex"];
const VISITS = [...LOOPS, ...FINDS];
const FOLDS = ["reduce", "reduceRight"];
const SORTS = ["sort", "toSorted"];

/** The callback itself, or a Proxy of it that takes the ordinary call, with the same answers. */
const pass = (callback) =>
	process.env.MAL_ORDINARY_CALLS === "1" && typeof callback === "function"
		? new Proxy(callback, {})
		: callback;

function sparse() {
	const values = [1, , 3, , 5];
	return values;
}

/** Whether the visit goes on, for the methods that a result can stop. */
const goesOn = (method) => method !== "some" && !method.startsWith("find");

for (const method of VISITS) {
	const on = goesOn(method);
	report(`${method} arguments`, () => {
		const values = ["a", "b"];
		return values[method](
			pass((value, index, array) => {
				note(value, index, array === values);
				return on;
			}),
		);
	});
	report(`${method} all arguments`, () =>
		["a"][method](
			pass(function () {
				note(arguments.length, arguments[0], arguments[1], show(arguments[2]));
				return on;
			}),
		),
	);
	report(`${method} rest`, () =>
		["a", "b"][method](
			pass((...all) => {
				note(all.length, all[1]);
				return on;
			}),
		),
	);
	report(`${method} defaults`, () =>
		[undefined, 2][method](
			pass((value = 9, index = 8, array = 7, extra = "missing") => {
				note(value, index, array.length, extra);
				return on;
			}),
		),
	);
	report(`${method} thisArg`, () =>
		[1][method](
			pass(function (value) {
				note(this.name, value);
				return on;
			}),
			{ name: "receiver" },
		),
	);
	report(`${method} without thisArg`, () =>
		[1][method](
			pass(function () {
				note(this === undefined);
				return on;
			}),
		),
	);
	report(`${method} sloppy`, () => [1][method](pass(notesReceiver(note, on)), "text"));
	report(`${method} sloppy without thisArg`, () =>
		[1][method](pass(notesReceiver(note, on))),
	);
	report(`${method} holes`, () =>
		sparse()[method](
			pass((value, index) => {
				note(index, value);
				return on;
			}),
		),
	);
	report(`${method} inherited index`, () => {
		const values = sparse();
		Object.setPrototypeOf(values, Object.create(Array.prototype, { 1: { value: "up" } }));
		return values[method](
			pass((value, index) => {
				note(index, value);
				return on;
			}),
		).length;
	});
	report(`${method} initial length`, () => {
		const values = [1, 2, 3];
		const result = values[method](
			pass((value) => {
				note(value);
				if (values.length < 6) values.push(value * 10);
				return on;
			}),
		);
		note(values);
		return result;
	});
	report(`${method} changes ahead`, () => {
		const values = [1, 2, 3, 4];
		return values[method](
			pass((value, index) => {
				note(index, value);
				if (index === (method.startsWith("findLast") ? 3 : 0)) {
					values[1] = "changed";
					delete values[2];
				}
				return on;
			}),
		);
	});
	report(`${method} shrinks`, () => {
		const values = [1, 2, 3, 4];
		return values[method](
			pass((value, index) => {
				note(index, value);
				values.length = 2;
				return on;
			}),
		);
	});
	report(`${method} turns into a table`, () => {
		const values = [1, 2, 3];
		return values[method](
			pass((value, index) => {
				note(index, value);
				if (index === 1)
					Object.defineProperty(values, 2, { get: () => (note("get"), 7) });
				return on;
			}),
		);
	});
	report(`${method} early exit`, () =>
		[1, 2, 3, 4][method](
			pass((value) => {
				note(value);
				return method === "every" ? value < 2 : value === 2;
			}),
		),
	);
	report(`${method} truthiness`, () =>
		["", 1, null, "x", NaN, 0n, {}][method](
			pass((value) => (method === "some" ? "" : value)),
		),
	);
	report(`${method} throws`, () =>
		[1, 2, 3][method](
			pass((value) => {
				note(value);
				if (value === 2) throw new RangeError("stop");
				return on;
			}),
		),
	);
	report(`${method} getter throws`, () => {
		const values = [1, 2, 3];
		Object.defineProperty(values, 1, {
			get() {
				throw new SyntaxError("get");
			},
		});
		return values[method](
			pass((value) => {
				note(value);
				return on;
			}),
		);
	});
	report(`${method} array-like`, () =>
		Array.prototype[method].call(
			{ length: 3, 0: "a", 2: "c" },
			pass((value, index, object) => {
				note(index, value, object.length);
				return on;
			}),
		),
	);
	report(`${method} string receiver`, () =>
		Array.prototype[method].call(
			"xy",
			pass((value, _index, object) => {
				note(value, typeof object);
				return on;
			}),
		),
	);
	report(`${method} empty`, () => [][method](pass(() => note("never"))));
	report(`${method} without callback`, () => [][method]());
	report(`${method} of an object`, () => [1][method](pass({})));
	report(`${method} order of checks`, () =>
		Array.prototype[method].call(
			{
				get length() {
					note("length");
					return 1;
				},
			},
			pass(null),
		),
	);
	report(`${method} bound`, () =>
		[1, 2][method](
			pass(
				function (value) {
					note(this.tag, value);
					return on;
				}.bind({ tag: "bound" }),
			),
			{ tag: "ignored" },
		),
	);
	report(`${method} bound twice`, () =>
		[1][method](
			pass(
				function () {
					note(this.tag);
					return on;
				}
					.bind({ tag: "inner" })
					.bind({ tag: "outer" }),
			),
		),
	);
	report(`${method} bound with arguments`, () =>
		[1, 2][method](
			pass(
				((first, value, index) => {
					note(first, value, index);
					return on;
				}).bind(null, "first"),
			),
		),
	);
	report(`${method} proxy`, () =>
		[1, 2][method](
			pass(
				new Proxy(
					(value) => {
						note(value);
						return on;
					},
					{
						apply: (target, self, list) => (note("apply", list.length), target(...list)),
					},
				),
			),
		),
	);
	report(`${method} native`, () => ["1", "", "3"][method](pass(Number)));
	report(`${method} class`, () => [1][method](pass(class Refused {})));
	report(
		`${method} async`,
		() => [1, 2][method](pass(async (value) => note(value))) !== null,
	);
	report(`${method} generator`, () => {
		const result = [1][method](
			pass(function* () {
				note("started");
			}),
		);
		const iterator = method === "map" || method === "flatMap" ? result[0] : result;
		const eagerEffects = effects.length;
		if (typeof iterator?.next === "function")
			return [result, eagerEffects, iterator.next().done];
		return [result, eagerEffects];
	});
	report(`${method} captured`, () => {
		let count = 0;
		const values = [5, 6, 7];
		values[method](
			pass(() => {
				count++;
				return on;
			}),
		);
		return count;
	});
	report(`${method} reassigned`, () => {
		let callback = (value) => {
			note("first", value);
			callback = () => note("second");
			return on;
		};
		return [1, 2, 3][method](pass(callback));
	});
	report(`${method} reentry`, () => {
		const outer = (value) => {
			note("outer", value);
			const inner = [value * 10, value * 10 + 1][method](
				pass((item) => {
					note("inner", item);
					return on;
				}),
			);
			return on && (note(inner), true);
		};
		return [1, 2][method](pass(outer));
	});
	report(`${method} reentry throws`, () =>
		[1, 2][method](
			pass((value) => {
				try {
					[value][method](
						pass(() => {
							throw new RangeError("inner");
						}),
					);
				} catch (error) {
					note(value, error);
				}
				return on;
			}),
		),
	);
	report(`${method} collection`, () => {
		const values = [{ n: 1 }, { n: 2 }, { n: 3 }];
		return values[method](
			pass((value, index, array) => {
				array[index] = null;
				collect();
				const made = Array.from(
					{ length: 50 },
					pass((_, at) => ({ at })),
				);
				note(value.n + made.length);
				return method.startsWith("find") ? index === 1 : on && value;
			}),
		);
	});
}

class Species extends Array {
	static get [Symbol.species]() {
		note("species");
		return Species;
	}
}
for (const method of ["map", "filter", "flatMap"]) {
	report(`${method} species`, () =>
		Species.from([1, 2, 3])[method](pass((value) => [value])),
	);
	report(`${method} species order`, () => {
		const values = [1];
		values.constructor = {
			get [Symbol.species]() {
				note("species");
				return function (length) {
					note("construct", length ?? "nothing");
					return {};
				};
			},
		};
		return values[method](
			pass((value) => {
				note("callback", value);
				return true;
			}),
		);
	});
	report(`${method} species refuses`, () => {
		const values = [1, 2];
		values.constructor = {
			[Symbol.species]: function () {
				return Object.freeze([]);
			},
		};
		return values[method](pass((value) => (note(value), true)));
	});
}
report("flatMap one level", () =>
	[1, 2].flatMap(pass((value) => [value, [value, [value]]])),
);
report("map holes that the program reads", () => {
	const mapped = [1, , 3, , 5].map(pass(String));
	const read = [];
	for (let at = 0; at < mapped.length; at++) read.push(mapped[at] ?? "missing");
	return read.join();
});
report("flatMap holes in results", () =>
	[1, 2].flatMap(pass((value) => [value, , value])),
);
report("flatMap kinds", () =>
	[1, 2, 3, 4].flatMap(pass((value) => ["ab", { length: 2 }, [], null][value - 1])),
);
report("flatMap effects that throw", () =>
	[1, 2].flatMap(
		pass((value) => {
			note("map", value);
			const part = [value, value];
			Object.defineProperty(part, 1, {
				get() {
					note("read", value);
					if (value === 2) throw new RangeError("part");
					return "read";
				},
			});
			return part;
		}),
	),
);

for (const method of FOLDS) {
	const join = (all, value) => `${all}${value}`;
	const add = (sum, value) => sum + value;
	const weigh = (sum, value, index) => sum + value * index;
	report(`${method} arguments`, () => {
		const values = ["a", "b"];
		return values[method](
			pass((all, value, index, array) => {
				note(all, value, index, array === values);
				return index;
			}),
			"seed",
		);
	});
	report(`${method} all arguments`, () =>
		["a"][method](
			pass(function () {
				note(arguments.length, this === undefined);
				return arguments[1];
			}),
			0,
		),
	);
	report(`${method} sloppy`, () => [1, 2][method](pass(notesReceiver(note, "all"))));
	report(`${method} omitted seed`, () => ["a", "b", "c"][method](pass(join)));
	report(`${method} undefined seed`, () => ["a", "b"][method](pass(join), undefined));
	report(`${method} empty`, () => [][method](pass(join)));
	report(`${method} empty with a seed`, () => [][method](pass(join), "seed"));
	report(`${method} holes only`, () => [, ,][method](pass(join)));
	report(`${method} one element`, () => [, "only", ,][method](pass(() => note("never"))));
	report(`${method} sparse`, () =>
		sparse()[method](
			pass((all, value, index) => (note(index), join(all, value))),
			"",
		),
	);
	report(`${method} array-like`, () =>
		Array.prototype[method].call({ length: 4, 1: "b", 3: "d" }, pass(join)),
	);
	report(`${method} throws`, () =>
		[1, 2, 3][method](
			pass((all, value) => {
				note(all, value);
				if (value === 2) throw new RangeError("stop");
				return all + value;
			}),
			0,
		),
	);
	report(`${method} grows`, () => {
		const values = [1, 2];
		return values[method](
			pass((all, value) => (values.push(value), all + value)),
			0,
		);
	});
	report(`${method} removes ahead`, () => {
		const values = [1, 2, 3, 4];
		return values[method](
			pass((all, value, index) => {
				note(index);
				delete values[method === "reduce" ? 2 : 1];
				return all + value;
			}),
			0,
		);
	});
	report(`${method} removes ahead of Numbers`, () => {
		const values = [1, 2, 3, 4];
		const step = (sum, value) => {
			delete values[method === "reduce" ? 2 : 1];
			return sum * 2 + value;
		};
		return values[method](pass(step), 0);
	});
	report(`${method} Numbers`, () => [1, 0.5, -3, 1e300, 2 ** 31][method](pass(add), 0));
	report(`${method} Numbers without a seed`, () => [1, 0.5, -3][method](pass(add)));
	report(`${method} Numbers with the index`, () =>
		[4, 5, 6.5, 7][method](pass(weigh), 0),
	);
	report(`${method} special Numbers`, () => [-0, -0][method](pass(add), -0));
	report(`${method} not a Number`, () => [1, NaN, 2][method](pass(add), 0));
	report(`${method} Infinity`, () => [Infinity, 1, -Infinity][method](pass(add), 0));
	report(`${method} Numbers, then a string`, () =>
		[1, 2, "3", 4, 5][method](pass(add), 0),
	);
	report(`${method} Numbers, then a hole`, () => [1, 2, , 4, 5][method](pass(add), 0));
	report(`${method} Numbers, then an object`, () =>
		[1, 2, { valueOf: () => (note("valueOf"), 3) }, 4][method](pass(add), 0),
	);
	report(`${method} Numbers, then undefined`, () =>
		[1, undefined, 2][method](pass(add), 0),
	);
	report(`${method} Numbers with a string seed`, () => [1, 2, 3][method](pass(add), ""));
	report(`${method} Numbers with a BigInt`, () => [1n, 2n][method](pass(add), 0n));
	report(`${method} Numbers mixed with a BigInt`, () => [1, 2n][method](pass(add), 0));
	report(`${method} Numbers that throw`, () => {
		const checked = (sum, value) => {
			if (value > 2) throw new RangeError(`${sum}`);
			return sum + value;
		};
		return [1, 2, 3, 4][method](pass(checked), 0);
	});
	report(`${method} bound`, () => {
		const scaled = function (sum, value) {
			return sum + value * this.scale;
		};
		return [1, 2, 3][method](pass(scaled.bind({ scale: 2 })), 0);
	});
	report(`${method} captured`, () => {
		let seen = 0;
		const scale = 3;
		const total = [1, 2][method](
			pass((sum, value) => (seen++, sum + value * scale)),
			0,
		);
		return [total, seen];
	});
	report(`${method} reassigned`, () => {
		let step = (sum, value) => {
			step = () => "second";
			return sum + value;
		};
		return [1, 2, 3][method](pass(step), 0);
	});
	report(`${method} reentry`, () =>
		[1, 2, 3][method](
			pass((sum, value) => sum + [value, value * 2][method](pass(add), 1)),
			0,
		),
	);
	report(`${method} collection`, () =>
		[1, 2, 3][method](
			pass((all, value) => {
				collect();
				return {
					all,
					value,
					made: Array.from(
						{ length: 20 },
						pass(() => ({})),
					).length,
				};
			}),
			null,
		),
	);
}

const mapped = (value, index) => (note(value, index), value * 2);
function* counting() {
	try {
		yield 1;
		yield 2;
		yield 3;
	} finally {
		note("closed");
	}
}
report("from an iterable", () => Array.from(counting(), pass(mapped)));
report("from an Array", () => Array.from([1, 2, , 4], pass(mapped)));
report("from an array-like", () => Array.from({ length: 3, 0: 1, 2: 3 }, pass(mapped)));
report("from a string", () =>
	Array.from(
		"a\u{1f600}b",
		pass((unit, index) => `${unit}${index}`),
	),
);
report("from arguments", () =>
	Array.from(
		[5, 6],
		pass(function () {
			note(arguments.length, this.tag);
			return arguments[0];
		}),
		{ tag: "receiver" },
	),
);
report("from sloppy", () => Array.from([1], pass(notesReceiver(note, 2)), "text"));
report("from closes the iterator", () =>
	Array.from(
		counting(),
		pass((value) => {
			if (value === 2) throw new RangeError("mapper");
			return value;
		}),
	),
);
report("from an iterator that throws", () =>
	Array.from(
		(function* () {
			yield 1;
			throw new SyntaxError("next");
		})(),
		pass(mapped),
	),
);
report("from changes ahead", () => {
	const values = [1, 2, 3];
	return Array.from(
		values,
		pass((value) => {
			note(value);
			if (value === 1) values.push(9);
			if (value === 2) values[2] = 8;
			return value;
		}),
	);
});
report("from a constructor", () =>
	Array.from.call(
		Species,
		[1, 2],
		pass((value) => value + 1),
	),
);
report("from without a mapper", () => Array.from([1, 2], pass(undefined)));
report("from a mapper that is no function", () => Array.from([1], pass("x")));
report("from bound", () =>
	Array.from(
		[1, 2],
		pass(
			function (value) {
				return value * this.by;
			}.bind({ by: 5 }),
		),
	),
);
report("from reassigned", () => {
	let mapper = (value) => ((mapper = () => "second"), value);
	return Array.from([1, 2, 3], pass(mapper));
});
report("from reentry", () =>
	Array.from(
		[1, 2],
		pass((value) =>
			Array.from(
				[value, value + 1],
				pass((inner) => inner * 2),
			),
		),
	),
);
report("from collection", () =>
	Array.from(
		[{ n: 1 }, { n: 2 }],
		pass((value) => (collect(), { was: value.n })),
	),
);

for (const method of SORTS) {
	const ascending = (left, right) => left - right;
	report(`${method} Numbers`, () =>
		[3, 0.5, -1, 1e9, -0, 0, 2 ** 40][method](pass(ascending)),
	);
	report(`${method} copies or changes`, () => {
		const values = [3, 1, 2];
		const result = values[method](pass(ascending));
		note(values, result === values);
		return result;
	});
	report(`${method} not a Number`, () => [3, NaN, 1, 2][method](pass(ascending)).length);
	report(`${method} holes and undefined`, () =>
		[3, , undefined, 1, , 2][method](
			pass((left, right) => {
				if (left === undefined || right === undefined) note("undefined");
				return left - right;
			}),
		),
	);
	report(`${method} mixed kinds`, () => [10, "9", 1, "2", 30][method](pass(ascending)));
	report(`${method} strings`, () =>
		["b", "a", "c"][method](pass((a, b) => (a < b ? -1 : a > b ? 1 : 0))),
	);
	report(`${method} stable`, () =>
		Array.from(
			{ length: 40 },
			pass((_, at) => ({ key: at % 3, at })),
		)
			[method](pass((left, right) => left.key - right.key))
			.map(pass(({ key, at }) => `${key}.${at}`)),
	);
	report(`${method} stable Numbers`, () =>
		[1.5, 1.25, 2.5, 2.25, 1.75][method](
			pass((left, right) => Math.trunc(left) - Math.trunc(right)),
		),
	);
	for (const [kind, result] of [
		["a string", (order) => String(order)],
		["an object", (order) => ({ valueOf: () => order })],
		["null", () => null],
		["undefined", () => undefined],
		["NaN", () => NaN],
		["-0", () => -0],
	])
		report(`${method} comparator returns ${kind}`, () =>
			[2, 1, 3][method](pass((left, right) => result(left - right))),
		);
	report(`${method} comparator returns a BigInt`, () => [2, 1][method](pass(() => 1n)));
	report(`${method} comparator returns a symbol`, () =>
		[2, 1][method](pass(() => Symbol())),
	);
	report(`${method} arguments`, () => {
		let most = 0;
		let receivers = 0;
		[2, 1][method](
			pass(function () {
				most = Math.max(most, arguments.length);
				if (this !== undefined) receivers++;
				return 0;
			}),
		);
		return [most, receivers];
	});
	report(`${method} sloppy`, () => [2, 1][method](pass(notesReceiver(note, 0))));
	report(`${method} throws`, () => {
		const values = [3, 2, 1];
		try {
			return values[method](
				pass(() => {
					throw new RangeError("compare");
				}),
			);
		} finally {
			note(values);
		}
	});
	report(`${method} Numbers that throw`, () => {
		const values = [3, 2, 1];
		const checked = (left, right) => {
			if (left - right !== 0) throw new RangeError("compare");
			return left - right;
		};
		try {
			return values[method](pass(checked));
		} finally {
			note(values);
		}
	});
	report(`${method} one element`, () => [1][method](pass(() => note("never"))));
	report(`${method} no comparator`, () => [10, 9, 1][method](pass(undefined)));
	report(`${method} not a function`, () => [2, 1][method](pass(null)));
	report(`${method} array-like`, () => {
		const object = { length: 3, 0: 3, 2: 1 };
		const result = Array.prototype[method].call(object, pass(ascending));
		note(object);
		return result === object ? "itself" : result;
	});
	report(`${method} bound`, () =>
		[1, 2, 3][method](
			pass(
				function (left, right) {
					return (left - right) * this.order;
				}.bind({ order: -1 }),
			),
		),
	);
	report(`${method} captured`, () => {
		const order = -1;
		return [1, 3, 2][method](pass((left, right) => (left - right) * order));
	});
	report(`${method} reassigned`, () => {
		let compare = (left, right) => {
			compare = () => 0;
			return left - right;
		};
		return [3, 1, 2, 5, 4][method](pass(compare));
	});
	report(`${method} changes the array`, () => {
		const values = [3, 1, 2];
		const result = values[method](
			pass((left, right) => {
				if (values.length < 4) values.push(0);
				return left - right;
			}),
		);
		return [result.slice(0, 3), values];
	});
	report(`${method} reentry`, () =>
		[3, 1, 2][method](
			pass(
				(left, right) =>
					[left, right][method](pass(ascending))[0] - right || left - right,
			),
		),
	);
	report(`${method} collection`, () =>
		[3, 1, 2].map(pass((n) => ({ n })))[method](
			pass((left, right) => {
				collect();
				return left.n - right.n;
			}),
		),
	);
}

for (const [name, values] of [
	["Float64Array", new Float64Array([3.5, 1, NaN, -0])],
	["Int8Array", new Int8Array([3, 1, 2])],
]) {
	for (const method of [...VISITS.filter(pass((of) => of !== "flatMap")), ...FOLDS])
		report(`${name} ${method}`, () => {
			const result = values[method](
				pass((first, second) => {
					note(first, second);
					return FOLDS.includes(method) ? first + second : goesOn(method);
				}),
			);
			return typeof result === "object" ? Array.from(result) : result;
		});
	for (const method of SORTS)
		report(`${name} ${method}`, () =>
			Array.from(values.slice()[method](pass((a, b) => b - a))),
		);
}

async function reportAsync(name, run) {
	effects = [];
	let result;
	try {
		result = show(await run());
	} catch (error) {
		result = `rejects ${error instanceof Error ? error.name : show(error)}`;
	}
	console.log(
		`${name} = ${result}${effects.length ? ` after ${effects.join("; ")}` : ""}`,
	);
}

async function* waiting() {
	try {
		yield 1;
		yield 2;
		yield 3;
	} finally {
		note("closed");
	}
}
const later = (value) => Promise.resolve(value);

(async () => {
	await reportAsync("fromAsync an async iterable", () =>
		Array.fromAsync(waiting(), pass(mapped)),
	);
	await reportAsync("fromAsync promises", () =>
		Array.fromAsync(
			[later(1), 2, later(3)],
			pass(async (value, index) => {
				note("start", value);
				await null;
				note("end", value);
				return value + index;
			}),
		),
	);
	await reportAsync("fromAsync an array-like", () =>
		Array.fromAsync(
			{ length: 2, 0: later("a"), 1: "b" },
			pass((value, index) => value + index),
		),
	);
	await reportAsync("fromAsync closes the iterator", () =>
		Array.fromAsync(
			waiting(),
			pass((value) => {
				if (value === 2) throw new RangeError("mapper");
				return value;
			}),
		),
	);
	await reportAsync("fromAsync a mapper that rejects", () =>
		Array.fromAsync(
			waiting(),
			pass(async (value) => {
				if (value === 2) throw new RangeError("mapper");
				return value;
			}),
		),
	);
	await reportAsync("fromAsync an element that rejects", () =>
		Array.fromAsync([1, Promise.reject(new SyntaxError("element"))], pass(mapped)),
	);
	await reportAsync("fromAsync bound", () =>
		Array.fromAsync(
			[1, 2],
			pass(
				function (value) {
					return value * this.by;
				}.bind({ by: 5 }),
			),
		),
	);
	await reportAsync("fromAsync thisArg", () =>
		Array.fromAsync(
			[1],
			pass(function (value) {
				return this.by + value;
			}),
			{ by: 4 },
		),
	);
	await reportAsync("fromAsync sloppy", () =>
		Array.fromAsync([1], pass(notesReceiver(note, 2)), "text"),
	);
	await reportAsync("fromAsync reassigned", () => {
		let mapper = (value) => ((mapper = () => "second"), value);
		return Array.fromAsync([1, 2, 3], pass(mapper));
	});
	await reportAsync("fromAsync interleaved", async () => {
		const [left, right] = await Promise.all([
			Array.fromAsync(
				[1, 2],
				pass((value) => (note("left", value), value)),
			),
			Array.fromAsync(
				[3, 4],
				pass((value) => (note("right", value), [value].map(pass((of) => of * 2)))),
			),
		]);
		return [...left, ...right];
	});
	await reportAsync("fromAsync reentry", () =>
		Array.fromAsync(
			[1, 2],
			pass(async (value, index) => {
				note("outer", value);
				const inner = await Array.fromAsync(
					[value, value * 10],
					pass((item) => {
						note("inner", item);
						return item + index;
					}),
				);
				return inner;
			}),
		),
	);
	await reportAsync("fromAsync collection", () =>
		Array.fromAsync(
			[{ n: 1 }, { n: 2 }],
			pass(async (value) => {
				collect();
				await null;
				return { was: value.n };
			}),
		),
	);
	await reportAsync("fromAsync a mapper that is no function", () =>
		Array.fromAsync([1], pass("x")),
	);
})();
