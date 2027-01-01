"use strict";
// Stores of `length` on arrays, from stack truncation to frozen and sparse receivers.
function truncate(stack, length) {
	stack.length = length;
	return stack.length;
}
const results = [];
const stack = [];
for (let round = 0; round < 5000; round++) {
	const base = stack.length;
	stack.push(round, round * 2);
	if (round % 3 === 0) stack.push("extra");
	results.push(truncate(stack, base + (round % 2)));
}
results.push(stack.length, stack.join(",").length);

const grown = [1, 2];
grown.length = 5;
results.push(grown.length, 3 in grown, JSON.stringify(grown));

const frozen = Object.freeze([1, 2, 3]);
try {
	frozen.length = 1;
	results.push("frozen written");
} catch (error) {
	results.push(error.constructor.name, frozen.length);
}
(function sloppy() {
	const write = new Function("array", "array.length = 0; return array.length;");
	results.push(write(Object.freeze([4, 5])));
})();

const sealed = Object.seal([1, 2, 3]);
try {
	sealed.length = 1;
	results.push("sealed written");
} catch (error) {
	results.push(error.constructor.name, sealed.length);
}
sealed.length = 5;
results.push(sealed.length);

const pinned = [1, 2, 3, 4];
Object.defineProperty(pinned, 2, { value: 3, configurable: false });
try {
	pinned.length = 0;
	results.push("pinned written");
} catch (error) {
	results.push(error.constructor.name, pinned.length);
}

for (const bad of [-1, 1.5, 2 ** 32]) {
	try {
		[1, 2].length = bad;
		results.push("accepted", bad);
	} catch (error) {
		results.push(error.constructor.name);
	}
}

const sparse = [];
sparse[100] = 1;
sparse.length = 3;
results.push(sparse.length, 100 in sparse);

const saved = Array.prototype.length;
try {
	Array.prototype.length = 2;
	results.push(Array.prototype.length, saved);
} finally {
	Array.prototype.length = saved;
}
console.log(results.slice(0, 6).join(" "), results.slice(-24).join(" "));

function checkBackwardFill() {
	const values = new Array(2048);
	const midpoint = values.length / 2;
	for (let index = values.length - 1; index >= midpoint; index--) {
		values[index] = { index };
	}
	const partialKeys = Object.keys(values);
	console.log(
		values[midpoint - 1] === undefined,
		midpoint - 1 in values,
		values.hasOwnProperty(midpoint - 1),
		partialKeys.length,
		partialKeys.every((key, index) => key === String(midpoint + index)),
	);

	const initialLength = values.length;
	values.length += 4;
	values[values.length - 1] = { index: values.length - 1 };
	values.length = initialLength;
	console.log(
		values.length,
		initialLength + 3 in values,
		values[initialLength - 1].index,
	);

	for (let index = midpoint - 1; index >= 0; index--) values[index] = { index };
	const keys = [];
	for (const key in values) keys.push(key);
	console.log(
		0 in values,
		values.hasOwnProperty(0),
		keys.length,
		keys.every((key, index) => key === String(index) && values[key].index === index),
	);

	values.length++;
	console.log(values.length, initialLength in values);
	console.log(
		delete values[midpoint],
		midpoint in values,
		values[midpoint] === undefined,
	);
	Object.freeze(values);
	console.log(
		Object.isFrozen(values),
		Reflect.set(values, 0, null),
		Reflect.set(values, midpoint, null),
		Reflect.deleteProperty(values, 0),
		Reflect.set(values, "length", 0),
		values[0].index,
		values.length,
	);

	const frozenHoles = Object.freeze(new Array(initialLength));
	console.log(
		Reflect.set(frozenHoles, initialLength - 1, null),
		initialLength - 1 in frozenHoles,
	);
}

checkBackwardFill();

const farIndex = 1_000_000_000;
const farExtension = [];
const farHole = [];
farHole.length = farIndex + 2;
for (const array of [farExtension, farHole]) {
	array[farIndex] = 42;
	console.log(array.length, array[farIndex], 0 in array, Object.keys(array).join(","));
}

// Each of these is one site that meets arrays and other objects that have a `length`.
function empty(list) {
	list.length = 0;
	return list.length;
}
class Stack extends Array {
	top() {
		return this[this.length - 1];
	}
}
function outcomes() {
	const written = [];
	const proxied = new Proxy([1, 2, 3], {
		set(target, key, value, receiver) {
			written.push(String(key), value);
			return Reflect.set(target, key, value, receiver);
		},
	});
	const accessor = {
		get length() {
			return written.length;
		},
		set length(value) {
			written.push("setter", value);
		},
	};
	const shifted = [1, 2, 3, 4, 5, 6];
	shifted.shift();
	shifted.shift();
	const sparseEnd = [1];
	sparseEnd[5000] = 2;
	const named = Object.assign([1, 2], { note: "kept" });
	const receivers = [
		[{ id: 1 }, { id: 2 }],
		shifted,
		Stack.of(1, 2, 3),
		proxied,
		accessor,
		{ length: 4 },
		Object.create([1, 2, 3]),
		sparseEnd,
		named,
		new Array(40).fill("x"),
		[1.5, 2.5],
		[],
	];
	const lengths = receivers.map(empty);
	receivers[0].push({ id: 3 });
	receivers[1].push(7, 8);
	receivers[2].push(9);
	return [
		lengths.join(" "),
		written.join(" "),
		receivers[0][0].id,
		receivers[1].join("|"),
		receivers[2].top(),
		Object.keys(receivers[6]).join("|"),
		named.note,
		Object.keys(receivers[9]).length,
	].join(", ");
}
for (let round = 0; round < 3; round++) console.log(outcomes());

// Cut elements stay gone when the array grows again, and the room that they had is used.
const reused = [];
for (let round = 0; round < 200; round++) {
	for (let value = 0; value < round % 23; value++) reused.push({ value });
	reused.length = round % 7;
	reused.length += 3;
	const gaps = reused.length - Object.keys(reused).length;
	if (round % 40 === 0)
		console.log(round, reused.length, gaps, reused.at(-1) === undefined);
}
console.log(reused.map((entry) => entry.value).join(""));

for (const value of ["2", 2.0, true, null, undefined, NaN, { valueOf: () => 1 }]) {
	const list = [1, 2, 3];
	try {
		list.length = value;
		console.log(typeof value, list.length, list.join("|"));
	} catch (error) {
		console.log(typeof value, error.name, list.length);
	}
}
