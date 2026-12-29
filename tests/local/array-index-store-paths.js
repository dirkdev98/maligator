"use strict";

// Each helper keeps one store site, so every case below reaches the same compiled site
// with a different receiver or key.
function storeAt(array, key, value) {
	array[key] = value;
}

function storeDouble(array, keys, index, value) {
	array[keys[index]] = value;
}

function attempt(array, key, value) {
	try {
		storeAt(array, key, value);
		return "stored";
	} catch (error) {
		return error.constructor.name;
	}
}

const results = {};

const dense = [0, 0, 0, 0, 0, 0, 0, 0];
for (let round = 0; round < 50; round++)
	for (let i = 0; i < dense.length; i++) storeAt(dense, i, round * 10 + i);
results.overwrite = dense.join();

const doubleKeys = new Float64Array([0, 1, 2, 3, -0]);
const doubles = [9, 9, 9, 9];
for (let i = 0; i < doubleKeys.length; i++) storeDouble(doubles, doubleKeys, i, i + 0.5);
results.doubleKeys = doubles.join();

const named = [1, 2, 3];
for (const key of [1.5, -1, Number.NaN, Infinity, -Infinity, 2 ** 32, 2 ** 32 - 1])
	storeAt(named, key, String(key));
results.nonIndexKeys = [named.length, ...Object.keys(named)].join();

const growing = [];
for (let i = 0; i < 20; i++) storeAt(growing, i, i * i);
storeAt(growing, 25, "gap");
results.append = [growing.length, growing[19], 20 in growing, growing[25]].join();

const holey = [1, , 3, , 5];
storeAt(holey, 1, 2);
storeAt(holey, 3, 4);
results.holes = [holey.join(), Object.keys(holey).length].join("|");

const frozen = Object.freeze([1, 2, 3]);
results.frozen = [attempt(frozen, 0, 9), attempt(frozen, 3, 9), frozen.join()].join();

const fixedShape = Object.preventExtensions([1, 2, 3]);
results.nonExtensible = [
	attempt(fixedShape, 1, 7),
	attempt(fixedShape, 3, 7),
	fixedShape.join(),
	fixedShape.length,
].join();

const readOnlyElement = [1, 2, 3];
Object.defineProperty(readOnlyElement, 1, { writable: false });
results.readOnlyElement = [
	attempt(readOnlyElement, 1, 8),
	attempt(readOnlyElement, 2, 8),
	readOnlyElement.join(),
].join();

const fixedLength = [1, 2, 3];
Object.defineProperty(fixedLength, "length", { writable: false });
results.readOnlyLength = [
	attempt(fixedLength, 2, 6),
	attempt(fixedLength, 3, 6),
	fixedLength.join(),
	fixedLength.length,
].join();

function readAt(array, index) {
	return array[index];
}

const missingTail = new Array(24);
missingTail[2] = "present";
missingTail[8] = undefined;
results.missingTail = [0, 2, 8, 11, 24].map((index) =>
	String(readAt(missingTail, index)),
);
const dictionaryElements = ["first"];
dictionaryElements[2_000_000] = "last";
results.dictionaryElements = [
	readAt(dictionaryElements, 0),
	readAt(dictionaryElements, 2_000_000),
	String(readAt(dictionaryElements, 2_000_001)),
];
Object.defineProperty(Array.prototype, "-1", { value: "negative", configurable: true });
try {
	results.negativeName = readAt(missingTail, -1);
} finally {
	delete Array.prototype["-1"];
}

let inheritedReads = 0;
Object.defineProperty(Array.prototype, "17", {
	configurable: true,
	get() {
		inheritedReads++;
		globalThis.__mal_collect_garbage?.();
		return { label: "inherited" };
	},
});
try {
	results.inheritedTail = [readAt(missingTail, 17).label, inheritedReads];
} finally {
	delete Array.prototype[17];
}

const setterLog = [];
const prototype = Object.create(Array.prototype, {
	2: {
		set(value) {
			setterLog.push(`proto:${value}`);
		},
		configurable: true,
	},
});
const inheriting = [0, 0];
Object.setPrototypeOf(inheriting, prototype);
storeAt(inheriting, 1, "own");
storeAt(inheriting, 2, "setter");
results.prototypeSetter = [
	inheriting.length,
	inheriting[1],
	2 in inheriting,
	setterLog.join(),
].join();

Object.defineProperty(Array.prototype, 4, {
	set(value) {
		setterLog.push(`array:${value}`);
	},
	configurable: true,
});
const afterProtector = [0, 1, 2, 3];
storeAt(afterProtector, 4, "intercepted");
storeAt(afterProtector, 0, "overwrite");
const holeAfterProtector = [0, 1, 2, 3, , 5];
storeAt(holeAfterProtector, 4, "hole");
results.arrayPrototypeSetter = [
	afterProtector.length,
	afterProtector[0],
	Object.hasOwn(afterProtector, 4),
	Object.hasOwn(holeAfterProtector, 4),
	setterLog.join(),
].join();
delete Array.prototype[4];

console.log(JSON.stringify(results, null, 1));
