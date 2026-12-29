let passed = 0;
function check(actual, expected, label) {
	if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(label);
	passed++;
}

function invoke(callback, ...args) {
	return (value) => callback(value, ...args);
}
function collect(...args) {
	return args;
}
const heap = { value: 42 };
const captured = invoke(collect, heap, "tail");
check(captured("first"), ["first", heap, "tail"], "captured rest survives its owner");
check(captured("second"), ["second", heap, "tail"], "captured rest is reusable");
check(collect(1, 2, ...[]), [1, 2], "empty suffix");
check(collect(1, 2, ...[3, 4]), [1, 2, 3, 4], "multiple prefixes");
check(collect(1, ..."💚x"), [1, "💚", "x"], "string iteration");
check(collect(1, ...[2], 3, ...[4]), [1, 2, 3, 4], "multiple spread fallback");
check(Math.max(-1, 7, ...[3, 4]), 7, "known builtin prefix");
const receiver = {
	name: "receiver",
	collect(...args) {
		return [this.name, ...args];
	},
};
check(receiver.collect(1, ...[2]), ["receiver", 1, 2], "method receiver");
check(receiver.collect?.(1, ...[2]), ["receiver", 1, 2], "optional method receiver");
let effects = 0;
const absent = null;
check(absent?.collect(++effects, ...[2]), undefined, "optional base short circuit");
const missing = undefined;
check(missing?.(++effects, ...[2]), undefined, "optional call short circuit");
check(effects, 0, "short circuit precedes arguments");

const order = [];
const iterable = {
	get [Symbol.iterator]() {
		order.push("iterator getter");
		return function () {
			let index = 0;
			return {
				next() {
					order.push("next" + index);
					return index++ === 0 ? { value: heap, done: false } : { done: true };
				},
			};
		};
	},
};
function prefix() {
	order.push("prefix");
	return { alive: 9 };
}
function suffix() {
	order.push("suffix");
	return iterable;
}
const target = {
	get call() {
		order.push("callee");
		return collect;
	},
};
check(
	target.call(prefix(), ...suffix()),
	[{ alive: 9 }, heap],
	"prefix roots across iterator calls",
);
check(
	order,
	["callee", "prefix", "suffix", "iterator getter", "next0", "next1"],
	"evaluation order",
);
order.length = 0;
try {
	0(prefix(), ...suffix());
} catch (error) {
	check(error instanceof TypeError, true, "noncallable error");
}
check(
	order,
	["prefix", "suffix", "iterator getter", "next0", "next1"],
	"iteration precedes callability",
);

let calls = 0;
const failing = {
	[Symbol.iterator]() {
		return {
			next() {
				throw new Error("iterator failed");
			},
		};
	},
};
try {
	(() => calls++)(heap, ...failing);
} catch (error) {
	check(error.message, "iterator failed", "iterator exception");
}
check(calls, 0, "throw prevents call");
check(collect(heap, ...[1]), [heap, 1], "argument stack restored after throw");
const wide = Array.from({ length: 20 }, (_, index) => ({ index }));
function readWide(depth) {
	if (depth !== 0) {
		const nested = readWide(0, ...wide);
		wide.length = 0;
		return [nested, arguments[20].index];
	}
	return arguments[20].index;
}
check(
	readWide(1, ...wide),
	[19, 19],
	"wide spread snapshots survive nesting and source mutation",
);

let constructorArgs = Array.from({ length: 20 }, (_, index) => ({ index }));
class WideBase {
	constructor(value) {
		constructorArgs.length = 0;
		this.boundary = [value, arguments[20].index, new.target.name];
	}
}
class WideDerived extends WideBase {
	constructor(values) {
		super("super", ...values);
	}
}
check(
	new WideDerived(constructorArgs).boundary,
	["super", 19, "WideDerived"],
	"wide super spread keeps its new.target",
);
constructorArgs = Array.from({ length: 20 }, (_, index) => ({ index }));
check(
	new WideBase("new", ...constructorArgs).boundary,
	["new", 19, "WideBase"],
	"wide new spread copies its arguments",
);

const overridden = [1, 2];
overridden[Symbol.iterator] = function* () {
	yield 7;
	yield 8;
};
check(collect(3, ...overridden), [3, 7, 8], "custom array iterator");
const sparse = [, 2];
check(collect(3, ...sparse), [3, undefined, 2], "array holes");
sparse.length = 5;
function withDefaults(first = "head", second, ...rest) {
	return [first, second, rest.length, rest.every((value) => value === undefined)];
}
check(
	withDefaults(...sparse),
	["head", 2, 3, true],
	"spread holes supply undefined arguments",
);
const inherited = Object.create(Array.prototype, {
	0: {
		get() {
			this[1] = "changed";
			return "inherited";
		},
	},
});
Object.setPrototypeOf(sparse, inherited);
check(
	collect(...sparse),
	["inherited", "changed", undefined, undefined, undefined],
	"spread observes inherited elements in order",
);
const remaining = [1, 2, 3].values();
remaining.next();
check(collect(...remaining), [2, 3], "spread resumes an array iterator");
check(collect(...remaining), [], "spread preserves iterator exhaustion");
let elementReads = 0;
const counted = {
	get value() {
		return ++elementReads;
	},
};
const sharedLiteral = [counted.value, 2];
check(
	[collect(...sharedLiteral), collect(0, ...sharedLiteral), elementReads],
	[[1, 2], [0, 1, 2], 1],
	"literal shared by two spreads",
);
const labelled = [1, 2];
labelled.label = "own data";
check(collect(0, ...labelled), [0, 1, 2], "array with other own properties");
class Pair extends Array {
	*[Symbol.iterator]() {
		yield "subclass";
	}
}
check(collect(0, ...Pair.from([1, 2])), [0, "subclass"], "array subclass iterator");

// After spreads took the intact protocol, a patch must reach later spreads wherever the
// intrinsics are mutable, and leave them intact where they are locked.
const originalIterator = Array.prototype[Symbol.iterator];
const replacementIterator = function* () {
	yield "patched";
};
try {
	Array.prototype[Symbol.iterator] = replacementIterator;
} catch {}
check(
	collect(0, ...[1, 2]),
	Array.prototype[Symbol.iterator] === replacementIterator ? [0, "patched"] : [0, 1, 2],
	"patched Array.prototype iterator",
);
try {
	Array.prototype[Symbol.iterator] = originalIterator;
} catch {}
const arrayIteratorPrototype = Object.getPrototypeOf([][Symbol.iterator]());
const originalNext = arrayIteratorPrototype.next;
const replacementNext = () => ({ done: true, value: undefined });
try {
	arrayIteratorPrototype.next = replacementNext;
} catch {}
check(
	collect(0, ...[1, 2]),
	arrayIteratorPrototype.next === replacementNext ? [0] : [0, 1, 2],
	"patched ArrayIterator next",
);
try {
	arrayIteratorPrototype.next = originalNext;
} catch {}

console.log(`trailing-spread-calls PASS ${passed}`);
