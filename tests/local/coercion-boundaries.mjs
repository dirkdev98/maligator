// Prints one JSON line per case: its name, what ran in order, and its result or error.
let seen;
function observe(name, run) {
	seen = [];
	let result;
	try {
		result = run();
	} catch (error) {
		result = error instanceof Error ? error.name : error;
	}
	console.log(JSON.stringify([name, seen.join(","), result ?? null]));
}
function note(entry, value) {
	seen.push(entry);
	return value;
}
/** An argument that logs its conversion and runs `effect` during it. */
function converts(value, effect = () => {}, entry = "convert") {
	return {
		valueOf() {
			note(entry);
			effect();
			return value;
		},
	};
}
function fails(entry = "convert") {
	return converts(
		0,
		() => {
			throw "escaped";
		},
		entry,
	);
}
/** Logs every operation that reaches `target`. */
function traced(target) {
	return new Proxy(target, {
		has: (object, key) => note(`has ${String(key)}`, Reflect.has(object, key)),
		get: (object, key, receiver) =>
			note(`get ${String(key)}`, Reflect.get(object, key, receiver)),
		set(object, key, value, receiver) {
			note(`set ${String(key)}`);
			return Reflect.set(object, key, value, receiver);
		},
		deleteProperty: (object, key) =>
			note(`delete ${String(key)}`, Reflect.deleteProperty(object, key)),
	});
}
function speciesArray(constructor, ...elements) {
	const array = [...elements];
	array.constructor = { [Symbol.species]: constructor };
	return array;
}
function withInherited(value, run) {
	Array.prototype[0] = value;
	try {
		return run();
	} finally {
		delete Array.prototype[0];
	}
}

const holes = (a) => {
	const b = a.map((x) => x);
	return `${0 in b} ${Object.is(b[1], 1)} ${0 in [...a]}`;
};
observe("map keeps a hole that spread fills", () => holes([, 1]));
observe("map and spread keep an explicit undefined", () => holes([undefined, 1]));
observe("map reads an inherited element through a hole", () =>
	withInherited("inherited", () => [holes([, 1]), [, 1].map((x) => x)[0]]),
);
observe("a mapped inherited element becomes an own element", () => {
	const mapped = withInherited("inherited", () => [, 1].map((x) => x));
	return [Object.hasOwn(mapped, 0), mapped[0]];
});
observe("sort skips holes and restores them at the end", () => {
	const sorted = [3, , 1].sort();
	return [sorted[0], sorted[1], 2 in sorted];
});
observe("sort asks whether an element exists", () => {
	Array.prototype.sort.call(traced({ length: 2, 1: "a" }));
});
observe("toSorted reads holes without asking whether they exist", () => {
	return Array.prototype.toSorted.call(traced({ length: 2, 1: "a" }));
});
observe("toReversed, toSpliced and with read holes as undefined", () => {
	const array = [, 1];
	return [array.toReversed(), array.toSpliced(1, 1), array.with(1, 2)].map(
		(copy) => copy.length === Object.keys(copy).length,
	);
});

const view = () => new Uint8Array([1, 2, 3, 4]);
const conversions = {
	"Array at": (value) => [1].at(value),
	"Array fill": (value) => [1].fill(0, value),
	"Array copyWithin": (value) => [1].copyWithin(value),
	"Array includes": (value) => [1].includes(1, value),
	"Array splice": (value) => [1].splice(value),
	"Array with": (value) => [1].with(value, 0),
	"Array length": (value) => Reflect.set([1], "length", value),
	"String at": (value) => "a".at(value),
	"String padEnd": (value) => "a".padEnd(value),
	"String repeat": (value) => "a".repeat(value),
	"String substring": (value) => "a".substring(value),
	"Number toFixed": (value) => (1).toFixed(value),
	"Number toString": (value) => (1).toString(value),
	"BigInt asIntN": (value) => BigInt.asIntN(value, 1n),
	"Math max": (value) => Math.max(1, value, 2),
	"Set union": (value) => new Set([1]).union({ size: value, has() {}, keys() {} }),
	"typed array element": (value) => (view()[0] = value),
	"typed array fill": (value) => view().fill(value),
	"typed array set": (value) => view().set([value, 1]),
	"typed array subarray": (value) => view().subarray(value),
	"DataView set": (value) => new DataView(new ArrayBuffer(1)).setInt8(0, value),
	"ArrayBuffer slice": (value) => new ArrayBuffer(1).slice(value),
	"Atomics store": (value) => Atomics.store(view(), 0, value),
	"Date setTime": (value) => new Date(0).setTime(value),
};
observe("every numeric argument converts once and lets its throw escape", () => {
	const wrong = [];
	for (const [name, use] of Object.entries(conversions)) {
		const before = seen.length;
		let thrown;
		try {
			use(fails());
		} catch (error) {
			thrown = error;
		}
		const count = seen.length - before;
		if (count !== 1 || thrown !== "escaped") wrong.push([name, count, String(thrown)]);
	}
	seen = [];
	return wrong;
});
observe("an array length converts twice", () => {
	const array = [1, 2, 3];
	array.length = converts(1);
	return array;
});
observe(
	"mixing BigInt and Number throws after both operands convert",
	() => converts(1n, undefined, "left") + converts(1, undefined, "right"),
);
observe(
	"a throwing left operand leaves the right one unconverted",
	() => fails("left") * converts(1, undefined, "right"),
);
observe("operators pass their own hint", () => {
	const value = { [Symbol.toPrimitive]: (hint) => note(hint, 1) };
	return [value + 1, value * 1, `${value}`, value < 2, value == 1, new Date(value) > 0];
});
observe("a collection key drops the sign of zero that an element keeps", () => [
	Object.is([...new Set([-0])][0], 0),
	Object.is([...new Map([[-0, 1]]).keys()][0], 0),
	Object.is([-0].concat()[0], -0),
	[-0].includes(0),
]);

observe("a Set loop visits what it adds and skips what it deletes", () => {
	const set = new Set([1, 2, 3]);
	for (const item of set) {
		note(item);
		if (item === 1) {
			set.delete(2);
			set.add(4);
		}
	}
});
observe("a finished Map iterator stays finished", () => {
	const map = new Map([[1, 1]]);
	const iterator = map.keys();
	const steps = [iterator.next(), iterator.next()];
	map.set(2, 2);
	return [...steps, iterator.next()].map((step) => step.done);
});
observe("an array iterator follows the array's length", () => {
	const array = [1, 2, 3];
	for (const item of array) {
		note(item);
		if (item === 1) array.pop();
		if (item === 2) array.push(5);
	}
});

observe("a lone surrogate stays a code unit until its other half joins it", () => {
	const high = "\ud83d";
	const pair = high + "\ude00";
	return [
		high.codePointAt(0) === 0xd83d,
		[...`${high}x${pair}`].length,
		pair === "\u{1f600}",
		high.isWellFormed(),
		high.toWellFormed() === "\ufffd",
		/^.$/u.test(pair),
		/^.$/.test(pair),
		pair.split("").length,
	];
});
observe("a lone surrogate cannot be encoded as a URI", () =>
	encodeURIComponent("a\ud83d"),
);
observe("a sticky expression continues at lastIndex and resets on a miss", () => {
	const expression = /a/y;
	const results = [];
	for (let step = 0; step < 4; step++)
		results.push(expression.test("aab"), expression.lastIndex);
	return results;
});
observe(
	"an expression converts lastIndex once per match and rewrites it on a miss",
	() => {
		const expression = /b/g;
		expression.lastIndex = converts(1);
		const first = expression.exec("abab")?.index;
		expression.lastIndex = converts(9);
		return [first, expression.exec("abab"), expression.lastIndex];
	},
);
observe("an expression copies an undefined source and flags as empty", () => {
	const copy = new RegExp({ [Symbol.match]: true, source: undefined, flags: undefined });
	return [copy.source, copy.flags];
});
observe("an expression without flags converts lastIndex and leaves it alone", () => {
	const expression = /b/;
	const lastIndex = converts(1);
	expression.lastIndex = lastIndex;
	return [expression.exec("b")?.index, expression.lastIndex === lastIndex];
});

const detaches = (buffer, value = 1) => converts(value, () => buffer.transfer());
observe("detaching while a value converts drops a typed array store", () => {
	const target = view();
	target[0] = detaches(target.buffer);
	return [target.length, 0 in target];
});
observe("detaching while a value converts fails a typed array fill", () => {
	const target = view();
	target.fill(detaches(target.buffer));
});
observe("detaching while a value converts fails typed array with", () => {
	const target = view();
	target.with(0, detaches(target.buffer));
});
observe("detaching while a value converts fails a DataView write", () => {
	const buffer = new ArrayBuffer(8);
	new DataView(buffer).setInt8(0, detaches(buffer));
});
observe("detaching while a value converts fails an atomic store", () => {
	const target = view();
	Atomics.store(target, 0, detaches(target.buffer));
});
observe("detaching while an index converts makes typed array slice fail", () => {
	const target = view();
	target.slice(detaches(target.buffer, 0));
});
const resizable = (length) => new ArrayBuffer(length, { maxByteLength: 8 });
const resizes = (buffer, length, value = 1) =>
	converts(value, () => buffer.resize(length));
observe("shrinking while a value converts drops the store past the end", () => {
	const buffer = resizable(4);
	const target = new Uint8Array(buffer);
	target[3] = resizes(buffer, 2);
	buffer.resize(4);
	return [...target];
});
observe("growing while a value converts fills the length from before", () => {
	const buffer = resizable(2);
	const target = new Uint8Array(buffer);
	target.fill(resizes(buffer, 4, 7));
	return [...target];
});
observe(
	"shrinking a fixed-length view out of bounds empties it until it fits again",
	() => {
		const buffer = resizable(4);
		const target = new Uint8Array(buffer, 2, 2);
		buffer.resize(3);
		const outside = [target.length, target.byteOffset, target[0]];
		buffer.resize(4);
		return [...outside, target.length, target.byteOffset, target[0]];
	},
);
observe("shrinking while an index converts keeps the part that is left", () => {
	const buffer = resizable(4);
	const source = new Uint8Array(buffer).fill(9);
	return [...source.slice(resizes(buffer, 2, 0))];
});
observe("a shared buffer grows under a tracking view and never shrinks", () => {
	const buffer = new SharedArrayBuffer(2, { maxByteLength: 8 });
	const target = new Uint8Array(buffer);
	target[3] = converts(5, () => buffer.grow(4));
	try {
		buffer.grow(2);
	} catch (error) {
		note(error.name);
	}
	return [...target];
});
observe("an atomic operation on a shared view uses its length from before", () => {
	const buffer = new SharedArrayBuffer(4, { maxByteLength: 8 });
	const target = new Int32Array(buffer);
	return Atomics.add(
		target,
		converts(1, () => buffer.grow(8)),
		1,
	);
});

observe(
	"DataView rejects its offset before the length converts",
	() => new DataView(new ArrayBuffer(2), converts(3, undefined, "offset"), converts(0)),
);
observe("DataView finds a detached buffer before the length converts", () => {
	const buffer = new ArrayBuffer(8);
	return new DataView(buffer, detaches(buffer, 0), converts(1, undefined, "length"));
});
observe("DataView judges its length by the size from before it converted", () => {
	const buffer = resizable(2);
	return new DataView(buffer, 0, resizes(buffer, 4, 4));
});
observe("DataView finds a buffer that shrank while the length converted", () => {
	const buffer = resizable(8);
	return new DataView(buffer, 4, resizes(buffer, 2, 4));
});
observe("DataView accepts a length that still fits", () => {
	const buffer = resizable(8);
	return new DataView(buffer, 1, resizes(buffer, 6, 4)).byteLength;
});
observe(
	"a typed array over a buffer converts both numbers before the detached check",
	() => {
		const buffer = new ArrayBuffer(8);
		return new Uint8Array(buffer, detaches(buffer, 0), converts(1, undefined, "length"));
	},
);
observe("a typed array keeps the only reference to its source's next method", () => {
	let item = 0;
	const source = {
		[Symbol.iterator]: () => ({
			get next() {
				return () => {
					const value = item++;
					return { done: value === 4, value: { valueOf: () => note(value, value) } };
				};
			},
		}),
	};
	return [...new Uint8Array(source)];
});

/** Constructs with a new target whose `prototype` getter logs. */
function constructs(constructor, ...args) {
	const target = function () {}.bind();
	Object.defineProperty(target, "prototype", { get: () => note("prototype", null) });
	const result = Reflect.construct(constructor, args, target);
	return Object.getPrototypeOf(result) === constructor.prototype;
}
const text = (entry) => ({ toString: () => note(entry, "1") });
observe("a typed array reads its prototype before it reads a buffer's bounds", () =>
	constructs(
		Uint8Array,
		new ArrayBuffer(2),
		converts(0, undefined, "offset"),
		converts(1),
	),
);
observe("a typed array reads its prototype before it steps an iterable", () =>
	constructs(Uint8Array, {
		get [Symbol.iterator]() {
			note("get iterator");
			return undefined;
		},
		get length() {
			return note("length", 0);
		},
	}),
);
observe("a typed array converts a length before it reads its prototype", () =>
	constructs(Uint8Array, 1),
);
observe("an error reads its prototype before its message", () =>
	constructs(TypeError, text("message"), {
		get cause() {
			return note("cause");
		},
	}),
);
observe("an aggregate error reads its prototype before its message and errors", () =>
	constructs(
		AggregateError,
		{ [Symbol.iterator]: () => note("errors", [].values()) },
		text("message"),
	),
);
observe("an expression reads its prototype before its pattern and flags", () =>
	constructs(RegExp, text("pattern"), { toString: () => note("flags", "g") }),
);
observe("a string converts before it reads its prototype", () =>
	constructs(String, text("value")),
);
observe("a buffer converts its length before it reads its prototype", () =>
	constructs(ArrayBuffer, converts(1)),
);
observe("every other constructor reads its prototype once", () => {
	const wrong = [];
	const inputs = [
		[Array, 1],
		[Boolean, 1],
		[DataView, new ArrayBuffer(1)],
		[Date, 0],
		[FinalizationRegistry, () => {}],
		[Map],
		[Number, 1],
		[Promise, () => {}],
		[Set],
		[SharedArrayBuffer, 1],
		[WeakMap],
		[WeakRef, {}],
		[WeakSet],
		[Error],
		[RangeError],
	];
	for (const [constructor, ...args] of inputs) {
		const before = seen.length;
		const inherits = constructs(constructor, ...args);
		if (!inherits || seen.length - before !== 1) wrong.push(constructor.name);
	}
	seen = [];
	return wrong;
});

const arrayLike = (prototype, own) =>
	Object.create(prototype, Object.getOwnPropertyDescriptors(own));
observe("push and unshift reach a proxy on the prototype chain", () => {
	const target = arrayLike(traced({}), { length: 1, 0: "a" });
	Array.prototype.push.call(target, "b");
	Array.prototype.unshift.call(target, "c");
	return [target[0], target[1], target[2], target.length];
});
observe("fill and reverse write to own elements without the prototype chain", () => {
	const target = arrayLike(traced({}), { length: 2, 0: "a", 1: "b" });
	Array.prototype.reverse.call(target);
	Array.prototype.fill.call(target, "z", 1);
	return [target[0], target[1]];
});
observe("push onto an object that inherits from a String wrapper hits its element", () =>
	Array.prototype.push.call(arrayLike(new String("ab"), { length: 1 }), "x"),
);
observe(
	"push onto an object that inherits from a typed array drops an invalid index",
	() => {
		const target = arrayLike(new Uint8Array(1), { length: 3 });
		return [Array.prototype.push.call(target, "x"), Object.hasOwn(target, 3)];
	},
);
observe("shift on a typed array cannot delete its last element", () => {
	const target = Object.defineProperty(view(), "length", { value: 4, writable: true });
	try {
		Array.prototype.shift.call(target);
	} finally {
		note([...target].join(" "));
	}
});
observe("splice deletes its tail from the end", () => {
	const target = { length: 4, 0: 0, 1: 1, 2: 2, 3: 3 };
	Array.prototype.splice.call(
		new Proxy(target, {
			deleteProperty: (object, key) => note(key, Reflect.deleteProperty(object, key)),
		}),
		0,
		2,
	);
	return target;
});
observe("at reads an index past 32 bits", () =>
	Array.prototype.at.call({ length: 2 ** 33, [2 ** 33 - 1]: "last", 0: "first" }, -1),
);
observe("Array.from rejects a length no array can have", () =>
	Array.from({ length: 2 ** 32 }),
);
observe("Array.from passes the whole length to another constructor", () => {
	Array.from.call(
		function (length) {
			note(length);
			throw new RangeError("length");
		},
		{ length: Infinity },
	);
});
observe("a species result that is a typed array receives converted elements", () => {
	const source = speciesArray(
		function () {
			return new Uint8Array(3);
		},
		257,
		"2",
		3.9,
	);
	return [
		source.map((x) => x),
		source.filter(() => true),
		source.flatMap((x) => [x]),
	].map((result) => result.join(" "));
});
observe("a species result that is too small rejects an element", () =>
	speciesArray(
		function () {
			return new Uint8Array(1);
		},
		1,
		2,
	).map((x) => x),
);
observe("a species result with a read-only length rejects an element past it", () => {
	const fixed = Object.defineProperty([], "length", { writable: false });
	try {
		speciesArray(function () {
			return fixed;
		}, 1).map((x) => x);
	} finally {
		note(fixed.length);
	}
});
observe("an ordinary species result receives own elements", () => {
	const source = speciesArray(Array, 1, 2);
	return source.filter((x) => x > 1);
});
class Returns {
	constructor(object) {
		return object;
	}
}
observe("a class field on a typed array converts and stores its element", () => {
	class Field extends Returns {
		0 = "7";
	}
	return new Field(view())[0];
});
observe("a class field cannot add an element to a typed array", () => {
	class Field extends Returns {
		9 = 1;
	}
	return new Field(view());
});
observe("a class field cannot replace a character of a String wrapper", () => {
	class Field extends Returns {
		0 = "x";
	}
	return new Field(new String("ab"));
});
observe("a class field cannot redefine an array's length", () => {
	class Field extends Returns {
		length = 1;
	}
	return new Field([1, 2]);
});
observe("a class field on an array adds an ordinary element", () => {
	class Field extends Returns {
		2 = "c";
	}
	return new Field(["a", "b"]);
});
