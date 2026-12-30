// Calls of built-in functions that a site only finds out about when it runs.
const lines = [];
const collect = () => (globalThis.__mal_collect_garbage ?? globalThis.gc)?.();
const shown = (value) => {
	if (typeof value === "bigint" || typeof value === "symbol") return String(value);
	if (typeof value === "function") return `function ${value.name}`;
	if (typeof value !== "object" || value === null)
		return Object.is(value, -0) ? "-0" : String(value);
	const named = prototypes.find(([, prototype]) => prototype === value);
	return named === undefined ? Object.prototype.toString.call(value) : named[0];
};
const prototypes = [
	["Object.prototype", Object.prototype],
	["Array.prototype", Array.prototype],
	["Function.prototype", Function.prototype],
	["Number.prototype", Number.prototype],
	["String.prototype", String.prototype],
	["Date.prototype", Date.prototype],
	["Map.prototype", Map.prototype],
];
function attempt(name, run) {
	let result;
	try {
		result = shown(run());
	} catch (error) {
		result = error.name;
	}
	lines.push(`${name}: ${result}`);
}
/** Each number of arguments has a site of its own, as compiled code passes them in different ways. */
function method(callee, object, args) {
	const [a, b, c, d] = args;
	object.run = callee;
	try {
		switch (args.length) {
			case 0:
				return object.run();
			case 1:
				return object.run(a);
			case 2:
				return object.run(a, b);
			case 3:
				return object.run(a, b, c);
			default:
				return object.run(a, b, c, d);
		}
	} finally {
		delete object.run;
	}
}
function plain(callee, [a, b, c, d], count) {
	switch (count) {
		case 0:
			return callee();
		case 1:
			return callee(a);
		case 2:
			return callee(a, b);
		case 3:
			return callee(a, b, c);
		default:
			return callee(a, b, c, d);
	}
}
function applied(callee, receiver, [a, b, c, d], count) {
	switch (count) {
		case 0:
			return callee.call(receiver);
		case 1:
			return callee.call(receiver, a);
		case 2:
			return callee.call(receiver, a, b);
		case 3:
			return callee.call(receiver, a, b, c);
		default:
			return callee.apply(receiver, [a, b, c, d]);
	}
}

const { proxy: revoked, revoke } = Proxy.revocable([], {});
revoke();
const trapped = [];
const values = {
	undefined: undefined,
	null: null,
	number: 1.5,
	negativeZero: -0,
	nan: Number.NaN,
	infinity: Number.POSITIVE_INFINITY,
	string: "a",
	index: "1",
	bigint: 3n,
	symbol: Symbol("s"),
	object: { a: 1, 1: 2 },
	many: Object.fromEntries(Array.from({ length: 70 }, (_, at) => [`k${at}`, at])),
	bare: Object.assign(Object.create(null), { a: 1 }),
	array: ["x", , "z"],
	instance: new (class extends Array {})(3),
	typed: new Uint8Array(3),
	function: (a) => a,
	date: new Date(1e12),
	proxy: new Proxy([1, 2], {
		getPrototypeOf: () => (trapped.push("prototype"), Map.prototype),
		getOwnPropertyDescriptor: (target, key) => (
			trapped.push(String(key)),
			Reflect.getOwnPropertyDescriptor(target, key)
		),
	}),
	revoked,
	converted: {
		toString() {
			collect();
			return "a";
		},
		valueOf() {
			collect();
			return 7;
		},
	},
	throwing: {
		[Symbol.toPrimitive]() {
			throw new RangeError("conversion");
		},
	},
};
const functions = {
	isArray: Array.isArray,
	getPrototypeOf: Object.getPrototypeOf,
	hasOwn: Object.hasOwn,
	is: Object.is,
	isNaN: globalThis.isNaN,
	isFinite: globalThis.isFinite,
	numberIsNaN: Number.isNaN,
	numberIsFinite: Number.isFinite,
	floor: Math.floor,
	max: Math.max,
	parseInt: globalThis.parseInt,
	keys: Object.keys,
};
const names = Object.keys(values);
for (const [name, callee] of Object.entries(functions))
	for (const first of names)
		for (const count of [0, 1, 2, 3, 4]) {
			if (count === 0 && first !== "object") continue;
			const second = count === 2 ? "a" : "1";
			attempt(`${name}(${first}) of ${count}`, () =>
				plain(callee, [values[first], second, "c", "d"], count),
			);
		}
const keys = ["a", "1", 1, "length", "k69", "missing", values.symbol, values.converted];
for (const receiver of names)
	for (const key of keys) {
		attempt(`${receiver} has own ${String(key)}`, () =>
			applied(Object.prototype.hasOwnProperty, values[receiver], [key, "a"], 1),
		);
		attempt(`${receiver} has own ${String(key)} of 2`, () =>
			Object.hasOwn(values[receiver], key),
		);
	}
attempt("has own nothing", () =>
	applied(Object.prototype.hasOwnProperty, { undefined: 1 }, [], 0),
);
attempt("has own as a method", () =>
	["a", "b", "1"].map((key) => ({ a: 1, 1: 1 }).hasOwnProperty(key)).join(),
);
lines.push(`traps ${trapped.join()}`);
attempt("three arguments", () => plain(Math.max, [1, 2, 3], 3));
attempt("three arguments after a receiver", () => applied(Math.max, null, [1, 2, 3], 3));

const parts = [
	"FullYear",
	"Month",
	"Date",
	"Hours",
	"Minutes",
	"Seconds",
	"Milliseconds",
];
for (const time of [0, -1, 1e12 + 123, 8.64e15, Number.NaN]) {
	const date = new Date(time);
	const local = parts.map((part) => date[`get${part}`]());
	const utc = parts.map((part) => date[`getUTC${part}`]("ignored"));
	// The zone of the machine is in the first list, so only what it adds up to is known.
	lines.push(
		`date ${[Object.is(new Date(...local).getTime(), date.getTime()), utc, date.getUTCDay(), date.valueOf(), (date.getDay() - new Date(...local).getDay()) | 0].join()}`,
	);
}
for (const receiver of ["object", "undefined", "number", "proxy"])
	for (const part of ["getTime", "valueOf", "getDate", "getUTCHours"])
		attempt(`${part} of ${receiver}`, () =>
			applied(Date.prototype[part], values[receiver], [1], 1),
		);

for (const [name, receiver] of [
	["array", () => [1, 2, 3]],
	["holes", () => [1, , ,]],
	["empty", () => []],
	["frozen", () => Object.freeze([1, 2])],
	["array-like", () => ({ length: 2, 0: "a", 1: "b" })],
]) {
	for (const count of [0, 1, 2, 3, 4])
		attempt(`push of ${count} on ${name}`, () => {
			const target = receiver();
			const { push } = Array.prototype;
			const length = applied(push, target, ["p", "q", "r", "s"], count);
			return `${length} ${Array.from(target).join()}`;
		});
	attempt(`pop on ${name}`, () => {
		const target = receiver();
		const { pop } = Array.prototype;
		return [pop.call(target), pop.call(target), target.length].join();
	});
}
// Everything that such a call is given outlives a collection in it.
attempt("a callback that collects", () => {
	const { map } = Array.prototype;
	const gather = (...all) =>
		method(map, ["a", "b", "c"].concat(all), [
			(value, at) => {
				const made = { value: `${value}${at}` };
				collect();
				return made.value;
			},
		]);
	return gather("d", "e").join();
});
attempt("a conversion that collects", () =>
	plain(Math.max, [values.converted, { valueOf: () => (collect(), 9) }, 3, 4], 4),
);
attempt("call as a value", () => {
	const { call, apply } = Function.prototype;
	const own = Object.prototype.hasOwnProperty;
	return [
		call.call(own, { a: 1 }, "a"),
		apply.call(own, { a: 1 }, ["b"]),
		call.call((a, b) => a + b, undefined, 1, 2),
	].join();
});
attempt("after an exception", () => {
	let caught = 0;
	for (let i = 0; i < 40; i++)
		try {
			if (plain(Object.getPrototypeOf, [i % 2 ? [] : null], 1) === Array.prototype)
				caught += 100;
		} catch {
			caught++;
		}
	return caught;
});
console.log(lines.join("\n"));
