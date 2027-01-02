"use strict";

class Hidden {
	#secret = 1;
	shown = 2;
	secret() {
		return ++this.#secret;
	}
}
function withProperties(value, properties) {
	for (const key of Object.keys(properties)) {
		Object.defineProperty(value, key, properties[key]);
	}
	return value;
}
const fixed = { value: 1, writable: false, configurable: false, enumerable: true };
const accessor = { get: () => 1, configurable: false, enumerable: true };
const makers = {
	"no property": () => ({}),
	"a field": () => ({ a: 1 }),
	"many names": () =>
		Object.fromEntries(Array.from({ length: 70 }, (_, at) => [`n${at}`, at])),
	"a fixed field": () => withProperties({}, { a: fixed }),
	"an accessor": () => withProperties({}, { a: accessor }),
	"a symbol": () => ({ [Symbol("s")]: 1 }),
	"a numeric name": () => ({ 7: 1 }),
	"a private field": () => new Hidden(),
	"no prototype": () => Object.create(null),
	"an array": () => [1, 2],
	"a sparse array": () => [, 1, ,],
	"a named array": () => Object.assign([1], { name: 1 }),
	"a function": () => () => 1,
	"a map": () => new Map([[1, 2]]),
	"a date": () => new Date(0),
	"an empty view": () => new Uint8Array(0),
	"a proxy": () => new Proxy({ a: 1 }, {}),
};

// A call that sees all kinds, next to those in the loops, which see one.
const frozen = (value) => Object.isFrozen(value);
const levels = {
	untouched: (value) => value,
	"not extensible": Object.preventExtensions,
	sealed: Object.seal,
	frozen: (value) => Object.freeze(value),
};
for (let round = 0; round < 3; round++) {
	for (const kind of Object.keys(makers)) {
		const results = [];
		for (const level of Object.keys(levels)) {
			const value = makers[kind]();
			if (levels[level](value) !== value) throw new Error(kind);
			results.push(
				[frozen(value), Object.isSealed(value), Object.isExtensible(value)]
					.map(Number)
					.join(""),
			);
		}
		if (round === 2) console.log(kind, results.join(" "));
	}
}

for (const value of [
	undefined,
	null,
	0,
	1.5,
	"text",
	"",
	true,
	Symbol.iterator,
	10n,
	NaN,
]) {
	console.log(typeof value, frozen(value), Object.is(Object.freeze(value), value));
}
console.log(
	Object.isFrozen(),
	Object.freeze(),
	Object.isFrozen({}, 1),
	Object.isFrozen(1, {}),
);

const revoked = Proxy.revocable({}, {});
revoked.revoke();
const refusing = new Proxy({ a: 1 }, { preventExtensions: () => false });
for (const run of [
	() => frozen(revoked.proxy),
	() => Object.freeze(revoked.proxy),
	() => Object.freeze(refusing),
	() => Object.freeze(new Uint8Array(1)),
	() => (Object.freeze([1]).push(2), 0),
	() => (Object.freeze({ a: 1 }).a = 2),
	() => (Object.freeze({ a: 1 }).b = 2),
]) {
	try {
		console.log(run());
	} catch (error) {
		console.log(error.constructor.name);
	}
}

// V8 disagrees with the specification on these between the two levels shown, since it leaves out
// their writable `length`.
for (const make of [() => [], () => new Array(3)]) {
	console.log(frozen(make()), frozen(Object.freeze(make())));
}

const hidden = Object.freeze(new Hidden());
console.log(frozen(hidden), hidden.secret(), hidden.secret());
let element = Object.freeze({
	type: "a",
	props: Object.freeze({ children: Object.freeze([1, 2]) }),
});
for (let at = 0; at < 200; at++) {
	element = Object.freeze({
		type: "b",
		props: Object.freeze({ at, children: Object.freeze([element]) }),
	});
}
console.log(frozen(element), frozen(element.props), frozen(element.props.children));

// One layout that gets more names, and integrity levels in between, in every order.
const grown = (names, level) => {
	const value = { first: 1, second: 2 };
	for (const name of names) value[name] = name;
	return level(value);
};
const steps = [
	() => grown(["x"], Object.freeze),
	() => grown([], Object.seal),
	() => grown(["y"], Object.seal),
	() => grown([], Object.freeze),
	...Array.from(
		{ length: 12 },
		(_, at) => () => grown([`z${at}`], Object.preventExtensions),
	),
	() => grown(["x", "y"], (value) => Object.freeze(Object.seal(value))),
	() => grown([], (value) => value),
	() => {
		const value = grown(["x"], (kept) => kept);
		delete value.first;
		return Object.freeze(value);
	},
];
const flagsOf = (value) =>
	Object.entries(Object.getOwnPropertyDescriptors(value)).map(
		([name, { writable, enumerable, configurable }]) =>
			`${name}${[writable, enumerable, configurable].map(Number).join("")}`,
	);
for (let round = 0; round < 3; round++) {
	for (const step of round === 1 ? steps.toReversed() : steps) {
		const value = step();
		const outcomes = [
			() => (value.first = 9),
			() => (value.added = 9),
			() => delete value.second,
		].map((change) => {
			try {
				change();
				return 1;
			} catch {
				return 0;
			}
		});
		if (round > 0) console.log(flagsOf(value).join(" "), outcomes.join(""), value.first);
	}
}

// Objects that others inherit from, where a store through them has worked before.
for (const level of [Object.seal, Object.freeze]) {
	const parent = { shared: 1, other: 2 };
	const store = (child) => {
		try {
			child.shared = 2;
			child.other = 3;
		} catch (error) {
			return error.constructor.name;
		}
		return Object.keys(child).join();
	};
	const before = [1, 2, 3].map(() => store(Object.create(parent)));
	level(parent);
	console.log(
		before.join(" "),
		[1, 2, 3].map(() => store(Object.create(parent))).join(" "),
	);
}
