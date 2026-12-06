"use strict";
// Small Maps hold up to four entries inline. Each scenario sets keys whose canonical
// bits identify them, then reports the entries in insertion order.
const symbol = Symbol("key");
const object = {};
function entries(map) {
	return [...map]
		.map(([key, value]) => `${typeof key}:${String(key)}=${value}`)
		.join(",");
}
function report(label, map) {
	console.log(`${label}: size=${map.size} ${entries(map)}`);
}

const numbers = new Map();
numbers.set(-0, "negative zero");
numbers.set(0, "zero");
numbers.set(NaN, "nan");
numbers.set(0 / 0, "other nan");
numbers.set(2, "int");
numbers.set(2.0, "same int");
report("numbers", numbers);
console.log(`numbers get: ${numbers.get(0)} ${numbers.get(NaN)} ${numbers.has(-0)}`);
console.log(`negative zero key: ${Object.is([...numbers.keys()][0], -0)}`);

const identities = new Map([[object, 1]]);
identities.set(symbol, 2);
identities.set(object, 3);
identities.set(null, 4);
report("identities", identities);
identities.set(undefined, 5);
identities.set(false, 6);
report("identities promoted", identities);

const mixed = new Map([["text", 1]]);
mixed.set(1, 2);
mixed.set("te" + "xt", 3);
mixed.set(true, 4);
mixed.set(1, 5);
report("mixed", mixed);

const deleted = new Map([
	[1, "a"],
	[2, "b"],
	[3, "c"],
]);
deleted.delete(2);
deleted.set(4, "d");
deleted.set(2, "e");
deleted.set(1, "f");
report("set after delete", deleted);

const iterated = new Map([[1, 1]]);
let visits = 0;
for (const [key, value] of iterated) {
	visits++;
	if (key < 6) iterated.set(key + 1, value * 2);
	iterated.set(key, -value);
}
report("set while iterating", iterated);
console.log(`visits ${visits}`);

let total = 0;
for (let round = 0; round < 2000; round++) {
	const map = new Map();
	const keys = [round, object, symbol, round + 0.5, round & 3];
	for (const key of keys) map.set(key, round);
	for (const key of keys) map.set(key, map.get(key) + 1);
	total += map.size + map.get(round & 3);
}
console.log(`churn ${total}`);
