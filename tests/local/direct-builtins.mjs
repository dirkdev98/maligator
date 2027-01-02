// Methods of collections and arrays with the receivers and arguments that a short way
// through the runtime takes, next to those that it has to leave to the general one.

function text(value) {
	if (Array.isArray(value)) {
		const items = [];
		for (let i = 0; i < value.length; i++)
			items.push(i in value ? text(value[i]) : "hole");
		return `[${items}]`;
	}
	if (Object.is(value, -0)) return "-0";
	if (value instanceof Map) return `Map{${[...value].map(text)}}`;
	if (value instanceof Set) return `Set{${[...value].map(text)}}`;
	if (ArrayBuffer.isView(value))
		return `${value.constructor.name}[${Array.prototype.map.call(value, text)}]`;
	if (typeof value === "string") return JSON.stringify(value);
	return typeof value === "object" && value !== null ? "{}" : String(value);
}

let group = "";
function show(name, run) {
	let answer;
	try {
		answer = text(run());
	} catch (error) {
		answer = error.name;
	}
	console.log(`${group} ${name}: ${answer}`);
}

const prefix =
	"a text that is too long to be copied whenever something is put behind it, ";
const join = (left, right) => left + right;

group = "collections";
{
	const get = (map, key) => map.get(key);
	const set = (map, key, value) => map.set(key, value);
	const has = (map, key) => map.has(key);
	const remove = (map, key) => map.delete(key);
	const add = (to, value) => to.add(value);
	const keys = [
		0,
		-0,
		NaN,
		1,
		1.5,
		-1,
		2 ** 31,
		"1",
		"ab",
		join("a", "b"),
		join(prefix, "x"),
		join(prefix, "x"),
		10n,
		10n,
		true,
		null,
		undefined,
		Symbol.iterator,
	];
	// The first few stay in small storage, all of them don't.
	for (const count of [3, keys.length]) {
		const map = new Map();
		const values = new Set();
		for (let i = 0; i < count; i++) {
			set(map, keys[keys.length - 1 - i], i);
			add(values, keys[keys.length - 1 - i]);
		}
		show(`${count} keys`, () => [map, values]);
		show(`${count} reads`, () => keys.map((key) => [get(map, key), has(map, key)]));
		show(`${count} members`, () => keys.map((key) => has(values, key)));
		show(`${count} removed`, () =>
			keys.map((key) => [remove(map, key), remove(values, key)]),
		);
		show(`${count} left`, () => [map.size, values.size]);
	}
	show("a small map that loses and gets keys", () => {
		const map = new Map();
		for (let round = 0; round < 4; round++) {
			for (let i = 0; i < 7; i++) set(map, `key ${i}`, i * round);
			for (let i = round; i < 7; i += 2) remove(map, join("key ", String(i)));
		}
		return map;
	});
	show("a map that changes under its iterator", () => {
		const map = new Map([["a", 1]]);
		const seen = [];
		for (const [key, value] of map) {
			seen.push(value);
			if (value > 5) break;
			remove(map, key);
			set(map, join("", "a"), value + 1);
		}
		return seen;
	});
	const held = {};
	for (const map of [new Map(), new WeakMap()]) {
		const name = map.constructor.name;
		show(`${name} without arguments`, () => [map.get(), map.has(), map.delete()]);
		show(`${name} set without arguments`, () => map.set() === map);
		show(`${name} set without a value`, () => [map.set(held) === map, get(map, held)]);
		show(`${name} further arguments`, () => [
			map.set(held, 1, 2) === map,
			map.get(held, 1),
			map.has(held, 1, 2),
		]);
		show(`${name} a text`, () => set(map, "text", 1) === map);
		show(`${name} a symbol`, () => set(map, Symbol("s"), 1) === map);
		show(`${name} a registered symbol`, () => set(map, Symbol.for("s"), 1) === map);
		show(`${name} removed`, () => [remove(map, held), remove(map, held), get(map, held)]);
	}
	show("WeakSet", () => {
		const weak = new WeakSet();
		return [
			add(weak, held) === weak,
			has(weak, held),
			remove(weak, held),
			has(weak, held),
		];
	});
	show("WeakSet of a Number", () => add(new WeakSet(), 1));
	class Doubled extends Map {
		get(key) {
			return `doubled ${super.get(key)}`;
		}
		set(key, value) {
			return super.set(key, value * 2);
		}
	}
	class Pairs extends Set {
		add(value) {
			super.add(value);
			super.add(-value);
			return "a pair";
		}
	}
	for (const [map, values] of [
		[new Map(), new Set()],
		[new Doubled(), new Pairs()],
		[new Map(), new Set()],
	])
		show(`methods of ${map.constructor.name}`, () => [
			set(map, 1, 2) === map,
			get(map, 1),
			has(map, 1),
			add(values, 4) === values,
			values,
		]);
	const receivers = {
		object: {},
		array: [],
		null: null,
		undefined,
		number: 1,
		map: new Map([[1, 2]]),
		set: new Set([1]),
		weak: new WeakMap(),
		inherits: Object.create(new Map()),
		proxied: new Proxy(new Map(), {}),
		prototype: Map.prototype,
	};
	for (const [name, receiver] of Object.entries(receivers)) {
		for (const method of ["get", "has", "set", "delete"])
			show(`Map ${method} of ${name}`, () =>
				text(Map.prototype[method].call(receiver, 1, 3)),
			);
		for (const method of ["add", "has", "delete"])
			show(`Set ${method} of ${name}`, () =>
				text(Set.prototype[method].call(receiver, 1)),
			);
	}
}

group = "borrowed";
{
	const get = (on, key) => on.get(key);
	const set = (on, key, value) => on.set(key, value);
	const has = (on, key) => on.has(key);
	const remove = (on, key) => on.delete(key);
	const add = (on, value) => on.add(value);
	const push = (on, value) => on.push(value);
	const at = (on, index) => on.at(index);
	const includes = (on, value) => on.includes(value);
	const indexOf = (on, value) => on.indexOf(value);
	const fill = (on, value) => on.fill(value);
	const key = {};
	const lenders = [Map, WeakMap, Set, WeakSet, Array, Int32Array];
	const borrowers = {
		object: () => ({ length: 2, 0: 1, 1: key }),
		array: () => [1, key],
		map: () => new Map([[key, 1]]),
		weakMap: () => new WeakMap([[key, 1]]),
		set: () => new Set([key]),
		weakSet: () => new WeakSet([key]),
		typed: () => new Int32Array(2),
		view: () => new DataView(new ArrayBuffer(8)),
		date: () => new Date(0),
		inherits: () => Object.create([1, key]),
		proxied: () => new Proxy([1, key], {}),
		function: () => function borrower() {},
	};
	const calls = {
		get: (on) => get(on, key),
		set: (on) => set(on, key, 2) === on,
		has: (on) => has(on, key),
		delete: (on) => remove(on, key),
		add: (on) => add(on, key) === on,
		push: (on) => push(on, 3),
		at: (on) => at(on, 0),
		includes: (on) => includes(on, key),
		indexOf: (on) => indexOf(on, key),
		fill: (on) => fill(on, 4) === on,
	};
	for (const lender of lenders)
		for (const [method, call] of Object.entries(calls)) {
			const value = lender.prototype[method];
			if (value === undefined) continue;
			for (const [name, make] of Object.entries(borrowers)) {
				const on = Object.defineProperty(make(), method, { value });
				show(`${lender.name} ${method} on ${name}`, () => [call(on), on.length, on[0]]);
			}
		}
}

group = "arrays";
{
	const log = [];
	const makers = {
		empty: () => [],
		numbers: () => [1, 2, 3],
		holes: () => [1, , 3],
		mixed: () => [1, "a", NaN, -0, 10n, join("a", "b"), prefix, null, undefined],
		length: () => new Array(5),
		frozen: () => Object.freeze([1, 2]),
		sealed: () => Object.seal([1, 2]),
		closed: () => Object.preventExtensions([1, , 2]),
		fixed: () => Object.defineProperty([1, 2], "length", { writable: false }),
		accessor: () =>
			Object.defineProperty([1, 2, 3], 1, {
				get: () => "read",
				set: (value) => log.push(`set ${text(value)}`),
				configurable: true,
			}),
		shortened: () => {
			const array = [1, 2, 3];
			array.length = 1;
			return array;
		},
		sparse: () => {
			const array = [1];
			array[2000] = 5;
			array.length = 4;
			return array;
		},
		proxied: () =>
			new Proxy([1, 2], {
				set(target, key, value) {
					log.push(`set ${String(key)}`);
					target[key] = value;
					return true;
				},
			}),
		derived: () =>
			new (class Rows extends Array {
				static get [Symbol.species]() {
					log.push("species");
					return Array;
				}
				push(...values) {
					log.push("push");
					return super.push(...values);
				}
			})(1, 2, 3),
	};
	const uses = {
		"push of nothing": (array) => array.push(),
		"push of one": (array) => array.push(9),
		"push of two": (array) => array.push(8, "nine"),
		"push of three": (array) => array.push(7, 8, {}),
		"push of four": (array) => array.push(6, 7, 8, "nine"),
		"push of a spread": (array) => array.push(...[1, , "t"]),
		"at of nothing": (array) => array.at(),
		"at from the end": (array) => array.at(-1),
		"at past the end": (array) => array.at(20),
		"indexOf of a text": (array) => array.indexOf("ab"),
		"indexOf of a BigInt": (array) => array.indexOf(10n),
		"indexOf of undefined": (array) => array.indexOf(undefined),
		"indexOf from the end": (array) => array.indexOf(3, -1),
		"includes of NaN": (array) => array.includes(NaN),
		"includes of undefined": (array) => array.includes(undefined),
		"includes of a long text": (array) => array.includes(join(prefix, "")),
		"includes from one": (array) => array.includes(1, 1),
		fill: (array) => array.fill(0),
		"fill from the end": (array) => array.fill("f", -2),
		"fill between": (array) => array.fill({}, 1, 3),
		"unshift of one": (array) => array.unshift("u"),
		"unshift of two": (array) => array.unshift(1, {}),
		"splice in": (array) => array.splice(1, 0, "s", {}),
		"splice out": (array) => array.splice(0, 2),
		slice: (array) => array.slice(1),
		concat: (array) => array.concat([1, , 2]),
	};
	for (const [use, run] of Object.entries(uses))
		for (const [name, make] of Object.entries(makers)) {
			const array = make();
			show(`${use}, ${name}`, () => run(array));
			show(`${use}, ${name}, after`, () => [[...log.splice(0)], array]);
		}
	const at = (array, index) => array.at(index);
	const includes = (array, value, from) => array.includes(value, from);
	const indexOf = (array, value, from) => array.indexOf(value, from);
	const fill = (array, value, from, to) => array.fill(value, from, to);
	const positions = [1.7, "1", NaN, undefined, null, -9, 2 ** 40, { valueOf: () => 1 }];
	for (const position of [...positions, Symbol("s"), 1n])
		show(`from ${typeof position === "object" ? "an object" : String(position)}`, () => [
			at([5, 6, 7], position),
			includes([5, 6, 7], 5, position),
			indexOf([5, 6, 7, 5], 5, position),
			fill([5, 6, 7], 0, position),
			fill([5, 6, 7], 0, 0, position),
		]);
	show("arguments that shorten the array", () => {
		const shorten = (array, to) => ({
			valueOf() {
				array.length = to;
				return 0;
			},
		});
		const [first, second, third] = [
			[1, 2, 3],
			[1, 2, 3],
			[1, 2, 3],
		];
		return [
			at(first, shorten(first, 0)),
			includes(second, undefined, shorten(second, 1)),
			fill(third, 7, shorten(third, 1), 3),
		];
	});
	show("a length that is filled in parts", () => {
		const array = new Array(10);
		array[3] = 1;
		const between = [...array.fill(2, 3, 8)];
		const gap = fill(new Array(4), 1, 2);
		const grown = [1, 2];
		grown.length = 6;
		return [between, array.fill(5), gap, fill(grown, "q", 2, 4), new Array(2).fill()];
	});
	show("a long length that is filled", () => {
		const array = new Array(70_000).fill(1);
		array.push(2);
		return [array.length, array[69_999], array.reduce((sum, item) => sum + item)];
	});
	show("a filled array keeps what it got", () => {
		const item = { kept: 1 };
		const array = new Array(4).fill(item);
		return array.every((each) => each === item) && array.length;
	});
}

group = "Array.from";
{
	const sources = {
		numbers: [1, 2],
		holes: [1, , 3],
		length: new Array(3),
		frozen: Object.freeze(["f"]),
		set: new Set([1, "a"]),
		map: new Map([[1, 2]]),
		text: "h\u{1F600}y",
		object: { length: 2, 0: "x" },
		typed: new Int8Array([1, 2]),
		number: 5,
		null: null,
		own: Object.assign([1, 2], {
			*[Symbol.iterator]() {
				yield "own";
			},
		}),
		derived: new (class Rows extends Array {})(1, 2, 3),
	};
	for (const [name, source] of Object.entries(sources)) {
		show(name, () => Array.from(source));
		show(`${name}, mapped`, () => Array.from(source, (item, index) => [index, item]));
	}
	show("a copy is another array", () => {
		const source = [1, {}];
		const copy = Array.from(source);
		copy.push(3);
		return [source.length, copy.length, copy[1] === source[1]];
	});
	show("another constructor", () => {
		class Rows extends Array {}
		const plain = Array.from(new Rows(1, 2, 3));
		return [Rows.from([1, 2]) instanceof Rows, plain instanceof Rows, plain];
	});
}

group = "typed arrays";
{
	const kinds = [
		Int8Array,
		Uint8Array,
		Uint8ClampedArray,
		Int16Array,
		Uint16Array,
		Int32Array,
		Uint32Array,
		Float32Array,
		Float64Array,
		BigInt64Array,
	];
	const sources = {
		empty: [],
		integers: [1, 2, 3],
		numbers: [1.5, -1, 300, 2 ** 33 + 5, NaN, -0, Infinity],
		holes: [1, , 3],
		texts: ["7", null, true],
		"a text behind numbers": [1, 2, "8", 4],
		"an object behind numbers": [1, { valueOf: () => 6 }, 3],
		BigInts: [1n, 2n],
		"a symbol": [1, Symbol("s")],
		frozen: Object.freeze([4, 5]),
		own: Object.assign([1, 2], {
			*[Symbol.iterator]() {
				yield 9;
			},
		}),
	};
	for (const Kind of kinds)
		for (const [name, source] of Object.entries(sources)) {
			show(`${Kind.name} of ${name}`, () => new Kind(source));
			show(`${Kind.name} from ${name}`, () => Kind.from(source));
			show(`${Kind.name} set to ${name}`, () => {
				const array = new Kind(9);
				array.set(source, 2);
				return array;
			});
		}
	for (const Kind of kinds.slice(0, -1)) {
		const array = new Kind(12);
		for (const value of [1, -1, 300, 1.5, NaN, -0, "5", null, { valueOf: () => 3 }])
			show(`${Kind.name} fill`, () => [
				array.fill(value, 2, 5) === array,
				array.fill(value, -3),
			]);
		show(`${Kind.name} fill of a BigInt`, () => array.fill(1n));
		show(`${Kind.name} fill from a text`, () => array.fill(4, "9", 11));
		show(`${Kind.name} fill everything`, () => array.fill(7));
	}
	show("a source that doesn't fit", () => new Int8Array(2).set([1, 2], 1));
	show("a conversion that throws keeps what came before", () => {
		const array = new Uint8Array(4);
		const item = {
			valueOf() {
				throw new Error("no number");
			},
		};
		try {
			array.set([1, item, 3]);
		} catch {}
		return array;
	});
	show("derived kinds", () => {
		class Bytes extends Uint8Array {}
		return [new Bytes([1, 2]) instanceof Bytes, Bytes.from([3, 4]) instanceof Bytes];
	});
	show("from of no kind", () => Object.getPrototypeOf(Int8Array).from([1]));
	show("a detached buffer", () => {
		const buffer = new ArrayBuffer(8);
		const array = new Int32Array(buffer);
		structuredClone(buffer, { transfer: [buffer] });
		const threw = [];
		for (const run of [
			() => array.fill(1),
			() => array.set([1]),
			() => new Int32Array(array),
		])
			try {
				run();
			} catch (error) {
				threw.push(error.name);
			}
		return threw;
	});
	show("a buffer that a conversion shortens", () => {
		const buffer = new ArrayBuffer(16, { maxByteLength: 16 });
		const array = new Int32Array(buffer).fill(3);
		array.fill({
			valueOf() {
				buffer.resize(8);
				return 9;
			},
		});
		return array;
	});
	show("a shared buffer", () => {
		const array = new Uint16Array(new SharedArrayBuffer(8)).fill(258);
		array.set([1, 2], 1);
		return array;
	});
}

group = "conversions";
{
	const log = [];
	const values = [
		0,
		-0,
		1,
		1.5,
		-3,
		NaN,
		Infinity,
		-Infinity,
		2 ** 53,
		1e300,
		5e-324,
		2 ** 31,
		"1",
		"",
		join(prefix, "x"),
		null,
		undefined,
		true,
		false,
		{},
		[],
		0n,
		10n,
		Symbol("s"),
	];
	for (const value of values) {
		const branches = [];
		if (Number.isInteger(value)) branches.push("integer");
		if (!Number.isFinite(value)) branches.push("not finite");
		if (Number.isNaN(value)) branches.push("NaN");
		else branches.push("not NaN");
		if (Boolean(value)) branches.push("true");
		show(String(value), () => [
			Number.isInteger(value),
			Number.isFinite(value),
			Number.isNaN(value),
			Boolean(value),
			branches,
		]);
	}
	const ofProduct = (left, right) => {
		const product = left * right;
		return [
			Number.isInteger(product),
			Number.isFinite(product) ? "finite" : "not finite",
			!Number.isNaN(product),
		];
	};
	show("products", () => [
		ofProduct(2, 3),
		ofProduct(0.5, 3),
		ofProduct(Infinity, 0),
		ofProduct(1e200, 1e200),
	]);
	show("constants", () => [
		Number.isInteger(5),
		Number.isInteger("5"),
		Number.isNaN("x"),
		Number.isFinite(1 / 0),
		String(12),
		String(null),
		Boolean(""),
	]);
	show("no arguments", () => [String(), Boolean(), Number.isInteger()]);
	const named = {
		toString() {
			log.push("toString");
			return "named";
		},
	};
	show("an object", () => {
		String(named);
		return [String(named, log.push("argument")), Boolean(named), log];
	});
	show("an object without a text", () => String(Object.create(null)));
	show("names of the program", () => {
		const String = (value) => `mine ${value}`;
		const Number = { isInteger: () => "mine" };
		return [String(1), Number.isInteger(1)];
	});
}

group = "handed on";
{
	const pass =
		(name) =>
		(object, ...rest) =>
			object[name].apply(object, rest);
	const at = pass("at");
	const push = pass("push");
	const get = pass("get");
	const add = pass("add");
	const list = [1, , "three"];
	show("reads", () => [
		at(list, -1),
		at(list, 1),
		at(list),
		at("text", 1),
		at(list, 0, 5),
	]);
	show("reads of what has none", () =>
		at({ at: Array.prototype.at, length: 1, 0: "own" }, 0),
	);
	show("nothing to read", () => at(null, 0));
	show("grows", () => [
		push(list),
		push(list, 4),
		push(list, 5, 6),
		push(list, 7, 8, 9),
		list,
	]);
	show("grows a frozen one", () => push(Object.freeze([1]), 2));
	show("collections", () => {
		const map = new Map([["a", 1]]);
		return [
			get(map, "a"),
			get(map),
			get(map, "a", "b"),
			add(new Set(), 1, 2),
			add(new Set()),
		];
	});
	show("another receiver", () => Map.prototype.get.apply(new Set(["a"]), ["a"]));
}

group = "read from an empty literal";
{
	const owns = {}.hasOwnProperty;
	const describe = {}.toString;
	const slice = [].slice;
	const shadowed = ((Object, Array) => {
		const own = {}.hasOwnProperty;
		const rest = [].slice;
		return (object, name, list) => [own.call(object, name), rest.call(list, 1)];
	})(Map, Set);
	const noun = { item: 1, __proto__: { kind: 2 } };
	show("own names", () => [owns.call(noun, "item"), owns.call(noun, "kind")]);
	show("own names, in place", () => [
		{}.hasOwnProperty.call(noun, "item"),
		[].hasOwnProperty.call(noun, "kind"),
	]);
	show("the kind of a value", () =>
		[[], noun, null, undefined, 1, show, /x/, new Map()].map((value) =>
			describe.call(value),
		),
	);
	show("array methods", () => [
		slice.call([1, 2, 3], 1),
		[].map.call("abc", (unit) => unit + unit),
		[].concat.apply([1], [[2], 3]),
	]);
	show("where the globals have other names", () => shadowed(noun, "item", "abc"));
	show("no receiver", () => owns.call(null, "item"));
	show("what the prototype has besides methods", () => [
		{}.constructor === Object,
		[].constructor === Array,
		{}.missing,
		[].length,
		{}.__proto__ === Object.prototype,
	]);
	show("a literal with something in it", () => [
		{ toString: 1 }.toString,
		[1].length,
		[, ,].length,
	]);
}
