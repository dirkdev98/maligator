"use strict";

const results = {};
const collect = globalThis.__mal_collect_garbage ?? globalThis.gc;

function read(record, key) {
	return record[key];
}

const first = { left: 3, right: 7 };
const second = { extra: 0, right: 11, left: 13 };
const keys = ["left", "right", "absent"];
const records = [first, second];
const selected = [];
for (let round = 0; round < 4; round++) {
	for (const record of records) {
		for (const key of keys) selected.push(read(record, key));
	}
}
first.left = 17;
delete second.right;
second.right = 19;
selected.push(read(first, "left"), read(second, "right"));
results["one site reads changing keys and layouts"] = selected;

const events = [];
const prototype = {
	get chosen() {
		events.push("get:" + this.marker);
		collect();
		return this.marker;
	},
};
const derived = Object.create(prototype);
derived.marker = "receiver";
const coercible = {
	[Symbol.toPrimitive](hint) {
		events.push("coerce:" + hint);
		collect();
		return "chosen";
	},
};
function receiver() {
	events.push("base");
	return derived;
}
function makeKey() {
	events.push("key");
	return coercible;
}
function readWithEffects(getBase, getKey) {
	return getBase()[getKey()];
}
read(derived, "chosen");
read(derived, "chosen");
events.length = 0;
const coerced = readWithEffects(receiver, makeKey);
const warmedCoercion = read(derived, coercible);
try {
	readWithEffects(() => null, makeKey);
} catch (error) {
	events.push(error.name);
}
const throwing = {
	toString() {
		events.push("throwing key");
		throw new Error("key failure");
	},
};
try {
	read(derived, throwing);
} catch (error) {
	events.push(error.message);
}
results["key evaluation and coercion run in order before an inherited getter"] = [
	coerced,
	warmedCoercion,
	events,
];

const proxyEvents = [];
const symbol = Symbol("left");
first[symbol] = 23;
const proxy = new Proxy(first, {
	get(target, key, self) {
		proxyEvents.push([typeof key, key === symbol, self === proxy]);
		collect();
		return Reflect.get(target, key, self);
	},
});
const symbolKey = {
	[Symbol.toPrimitive]() {
		return symbol;
	},
};
results["a warmed site preserves symbols and proxy receivers"] = [
	read(first, "left"),
	read(first, "left"),
	read(proxy, "left"),
	read(proxy, symbol),
	read(proxy, symbolKey),
	proxyEvents,
];

const typed = new Uint8Array([29]);
const indexedPrototype = Object.create(Uint8Array.prototype, {
	1: {
		get() {
			return "inherited typed index";
		},
	},
	"01": {
		get() {
			return this[0] + 1;
		},
	},
});
Object.setPrototypeOf(typed, indexedPrototype);
const sparse = [, 31];
const arrayPrototype = Object.create(Array.prototype, {
	0: {
		get() {
			return this.length;
		},
	},
});
Object.setPrototypeOf(sparse, arrayPrototype);
results["numeric strings follow receiver-specific index rules"] = [
	read(typed, "0"),
	read(typed, "-0"),
	read(typed, "1"),
	read(typed, "01"),
	read(sparse, "0"),
	read(sparse, "1"),
	read("aλ", 1),
	read("aλ", "1"),
];

function readReconstructed(record, suffix) {
	return read(record, ["fresh", suffix].join("-"));
}
const changing = { "fresh-name": 37 };
const atom = Object.keys(changing)[0];
read(changing, atom);
read(changing, atom);
const reconstructed = [
	readReconstructed(changing, "name"),
	readReconstructed(changing, "name"),
	readReconstructed(changing, "missing"),
];
delete changing["fresh-name"];
collect();
reconstructed.push(readReconstructed(changing, "name"));
for (let index = 0; index < 12; index++) {
	reconstructed.push(readReconstructed(changing, String(index)));
}
Object.defineProperty(changing, "fresh-name", {
	get() {
		collect();
		return 41;
	},
});
reconstructed.push(readReconstructed(changing, "name"));
reconstructed.push(readReconstructed(changing, "name"));
results["reconstructed names and deleted fields survive collection"] = reconstructed;

function answers(table) {
	const rounds = [];
	for (let round = 0; round < 3; round++) {
		rounds.push(
			"alpha beta gamma toString 7 07 unheard-of".split(" ").map((word) => {
				const value = read(table, word);
				return typeof value === "function" ? "function" : value;
			}),
		);
		if (round === 1) collect();
	}
	return rounds;
}
const table = { alpha: 1, beta: 2, 7: "index", "07": "text" };
const tableAnswers = [answers(table)];
table.gamma = 3;
tableAnswers.push(answers(table));
let betaReads = 0;
Object.defineProperty(table, "beta", { configurable: true, get: () => ++betaReads });
tableAnswers.push(answers(table));
delete table.alpha;
tableAnswers.push(answers(table));
Object.defineProperty(Object.prototype, "alpha", {
	configurable: true,
	value: "root",
});
tableAnswers.push(answers(table));
Object.setPrototypeOf(table, { alpha: "parent", toString: "shadowed" });
delete Object.prototype.alpha;
tableAnswers.push(answers(table));
Object.setPrototypeOf(table, null);
tableAnswers.push(answers(table));
results["words cut from a text see every change of the table they are looked up in"] =
	tableAnswers;

function readFunctionName(receiver) {
	return receiver.fixtureFlag;
}
function flagReceiver() {}
const functionValues = [readFunctionName(flagReceiver), readFunctionName(flagReceiver)];
Object.defineProperty(Function.prototype, "fixtureFlag", {
	configurable: true,
	get() {
		return this === flagReceiver ? "inherited flag" : "different receiver";
	},
});
functionValues.push(readFunctionName(flagReceiver));
delete Function.prototype.fixtureFlag;
functionValues.push(readFunctionName(flagReceiver));
results["a function name miss sees Function.prototype mutations"] = functionValues;

function readFunctionPrototype(receiver) {
	return receiver.prototype;
}
function LazyPrototype() {}
Object.setPrototypeOf(LazyPrototype, null);
delete LazyPrototype.length;
delete LazyPrototype.name;
const prototypeKey = Object.keys({ prototype: 1 })[0];
const ordinaryWithoutPrototype = Object.create(null);
const ordinaryMiss = read(ordinaryWithoutPrototype, prototypeKey);
read(ordinaryWithoutPrototype, prototypeKey);
const lazyPrototype = readFunctionPrototype(LazyPrototype);
results["ordinary name misses preserve a function's lazy prototype"] = [
	ordinaryMiss,
	typeof lazyPrototype,
	lazyPrototype?.constructor === LazyPrototype,
];

const negativeArray = [];
const negativeReads = [read(negativeArray, -1), read(negativeArray, -1)];
Object.defineProperty(Object.prototype, "-1", {
	configurable: true,
	value: "object prototype",
});
negativeReads.push(read(negativeArray, -1));
delete Object.prototype["-1"];
Object.defineProperty(Array.prototype, "-1", {
	configurable: true,
	get() {
		return this === negativeArray ? "array prototype" : "different receiver";
	},
});
negativeReads.push(read(negativeArray, -1));
delete Array.prototype["-1"];
negativeReads.push(read(negativeArray, -1));
results["negative array numbers see prototype changes as named keys"] = negativeReads;

const indexedDictionary = Object.create(null);
const dictionaryReads = [read(indexedDictionary, 41)];
Object.defineProperty(indexedDictionary, "41", {
	configurable: true,
	get() {
		return this === indexedDictionary ? "own index getter" : "different receiver";
	},
});
dictionaryReads.push(read(indexedDictionary, 41));
delete indexedDictionary[41];
dictionaryReads.push(read(indexedDictionary, 41));
results["numeric dictionary misses yield to an own index getter"] = dictionaryReads;

console.log(
	JSON.stringify(results, (_key, value) => (value === undefined ? "undefined" : value)),
);
