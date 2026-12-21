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

console.log(
	JSON.stringify(results, (_key, value) => (value === undefined ? "undefined" : value)),
);
