"use strict";
const collectGarbage =
	globalThis.__mal_collect_garbage ?? globalThis.$262?.gc ?? globalThis.gc ?? (() => {});
const log = [];
function listed(values, extra) {
	return {
		size: values.length,
		has(value) {
			return values.includes(value);
		},
		keys() {
			return values.values();
		},
		...extra,
	};
}
class Counted {
	constructor(values) {
		this.values = values;
	}
	get size() {
		log.push("size");
		collectGarbage();
		return { valueOf: () => this.values.length };
	}
	has(value) {
		log.push("has");
		return this.values.includes(value);
	}
	keys() {
		log.push("keys");
		let index = 0;
		const values = this.values;
		return {
			get next() {
				log.push("next");
				return () =>
					index < values.length
						? { value: values[index++], done: false }
						: { done: true };
			},
		};
	}
}
const inherited = {
	has(value) {
		return value === 1;
	},
	keys() {
		return [1][Symbol.iterator]();
	},
};
const shapes = [
	() => listed([2]),
	() => listed([4, 1], { extra: true }),
	() => Object.assign(Object.create(inherited), { size: 1 }),
	() => new Counted([1, 3]),
	() => new Map([[1, "a"]]),
	() => new Set([2, 3]),
	() =>
		new Proxy(listed([1]), {
			get(target, key, receiver) {
				log.push("get:" + String(key));
				return Reflect.get(target, key, receiver);
			},
		}),
	() => ({
		get size() {
			log.push("size-getter");
			return 0;
		},
		get has() {
			log.push("has-getter");
			return () => false;
		},
		get keys() {
			log.push("keys-getter");
			return function* () {};
		},
	}),
];
const methods = [
	"difference",
	"intersection",
	"union",
	"symmetricDifference",
	"isSubsetOf",
	"isSupersetOf",
	"isDisjointFrom",
];
function observe(receiver, method, other) {
	try {
		const result = receiver[method](other);
		return result instanceof Set ? [...result].join(",") : String(result);
	} catch (error) {
		return error.constructor.name;
	}
}
const rows = [];
function round(label) {
	for (const [index, make] of shapes.entries()) {
		for (const receiver of [new Set([1]), new Set([1, 2, 3, 4, 5])]) {
			for (const method of methods) {
				log.length = 0;
				const result = observe(receiver, method, make());
				rows.push(
					`${label}:${index}:${receiver.size}:${method}=${result}[${log.join(" ")}]`,
				);
			}
		}
	}
}
for (let warm = 0; warm < 3; warm++) round("warm" + warm);
inherited.has = (value) => value === 2;
inherited.keys = () => [2][Symbol.iterator]();
round("prototype-methods");
Object.defineProperty(inherited, "size", { value: 1 });
shapes[2] = () => Object.create(inherited);
round("inherited-size");
const failures = [
	["nan", { size: NaN, has() {}, keys() {} }],
	["negative", { size: -1, has() {}, keys() {} }],
	["has", { size: 1, has: 1, keys() {} }],
	["keys", { size: 1, has() {}, keys: null }],
	["keys-primitive", { size: 1, has() {}, keys: () => 1 }],
	["next-missing", { size: 1, has() {}, keys: () => ({}) }],
	[
		"size-throws",
		{
			get size() {
				throw new RangeError("size");
			},
		},
	],
	[
		"keys-throws",
		{
			size: 0,
			has() {},
			get keys() {
				throw new SyntaxError("keys");
			},
		},
	],
];
for (const [name, other] of failures) {
	for (const method of methods)
		rows.push(`${name}:${method}=${observe(new Set([1, 2]), method, other)}`);
}
const arrayIteratorPrototype = Object.getPrototypeOf([][Symbol.iterator]());
const intrinsicNext = arrayIteratorPrototype.next;
let patchedNext = 0;
arrayIteratorPrototype.next = function () {
	patchedNext++;
	return intrinsicNext.call(this);
};
round("patched-next");
arrayIteratorPrototype.next = intrinsicNext;
round("restored-next");
console.log(JSON.stringify({ rows, patchedNext }));
