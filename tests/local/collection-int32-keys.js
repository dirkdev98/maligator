"use strict";

let passed = 0;
function check(name, condition) {
	if (!condition) throw new Error("FAIL " + name);
	passed++;
}

const INT32_MAX = 2 ** 31 - 1;
const INT32_MIN = -(2 ** 31);

// Sizes above four leave the small inline table for hashed storage.
function int32Map(size) {
	const map = new Map();
	for (let key = 0; key < size; key++) map.set(key, key * 2);
	return map;
}

function int32Set(size) {
	const set = new Set();
	for (let key = 0; key < size; key++) set.add(key);
	return set;
}

function keysOf(collection) {
	return Array.from(collection.keys(), (key) =>
		Object.is(key, -0) ? "-0" : String(key),
	).join(",");
}

const LOOKUPS = 64;

function lookups(map, set, size) {
	let sum = 0;
	for (let i = 0; i < LOOKUPS; i++) {
		const key = i % size;
		sum += map.get(key);
		if (map.has(key + size)) sum += 1000;
		if (set.has(key)) sum += 1;
		set.add(key);
		map.set(key, map.get(key) + 1);
	}
	return sum;
}

function expectedLookups(size) {
	const values = Array.from({ length: size }, (_, key) => key * 2);
	let sum = 0;
	for (let i = 0; i < LOOKUPS; i++) {
		const key = i % size;
		sum += values[key] + 1;
		values[key]++;
	}
	return sum;
}

function visits(key, size) {
	return Math.floor((LOOKUPS - 1 - key) / size) + 1;
}

for (const size of [3, 16]) {
	const map = int32Map(size);
	const set = int32Set(size);
	check("lookups " + size, lookups(map, set, size) === expectedLookups(size));
	check("lookups keep sizes " + size, map.size === size && set.size === size);
	check("zero " + size, map.get(-0) === visits(0, size) && map.has(-0) && set.has(-0));
	map.set(-0, "zero");
	set.add(-0);
	check(
		"negative zero updates the +0 entry " + size,
		map.size === size &&
			map.get(0) === "zero" &&
			set.size === size &&
			Object.is(map.keys().next().value, 0) &&
			Object.is(set.values().next().value, 0),
	);
	check(
		"NaN is absent " + size,
		map.get(NaN) === undefined && !map.has(NaN) && !set.has(NaN),
	);
	check(
		"no coercion " + size,
		map.get("1") === undefined && !set.has("1") && !map.has(1n),
	);
	check(
		"doubles " + size,
		map.get(1.5) === undefined && !set.has(0.5) && map.get(4 / 2) === 4 + visits(2, size),
	);
	check(
		"bounds absent " + size,
		!map.has(INT32_MAX) && !set.has(INT32_MIN) && !map.has(2 ** 31),
	);
}

function boundaries(map, set) {
	for (const key of [INT32_MAX, INT32_MIN]) {
		map.set(key, "int32 " + key);
		set.add(key);
	}
	return (
		map.get(INT32_MAX) === "int32 " + INT32_MAX &&
		map.get(INT32_MIN) === "int32 " + INT32_MIN &&
		set.has(INT32_MAX) &&
		set.has(INT32_MIN) &&
		map.get(2 ** 31) === undefined &&
		!set.has(INT32_MIN - 1) &&
		map.get(-1) === undefined
	);
}
check("int32 boundaries stay int32 keys", boundaries(int32Map(16), int32Set(16)));
check("small int32 boundaries", boundaries(int32Map(2), int32Set(2)));

function beyondInt32(map, set) {
	map.set(2 ** 31, "above");
	map.set(INT32_MIN - 1, "below");
	map.set(NaN, "nan");
	set.add(2 ** 31);
	set.add(NaN);
	return (
		map.get(2 ** 31) === "above" &&
		map.get(INT32_MIN - 1) === "below" &&
		map.get(NaN) === "nan" &&
		map.get(Number("not a number")) === "nan" &&
		map.get(2) === 4 &&
		set.has(2 ** 31) &&
		set.has(NaN) &&
		set.has(2) &&
		!set.has(2 ** 31 + 1)
	);
}
check("keys beyond int32 widen hashed storage", beyondInt32(int32Map(16), int32Set(16)));
check("keys beyond int32 widen small storage", beyondInt32(int32Map(3), int32Set(3)));

// A set right after a read or set of the same key takes the entry hint. A key equal under
// SameValueZero but held as a double updates that entry and keeps its key.
function hintedUpdates(size) {
	const map = int32Map(size);
	const half = Number("0.5");
	map.get(1 + half - half);
	map.set(1, "int32 one");
	map.get(2);
	map.set(2 + half - half, "integral two");
	for (const key of [INT32_MAX, INT32_MIN]) {
		map.set(key, "first");
		map.get(key);
		map.set(key + half - half, "integral " + key);
	}
	map.set(2 ** 31, "above");
	map.set(INT32_MAX + 1, "above again");
	map.set(NaN, "nan");
	map.set((half / 0) * 0, "nan again");
	const keys = Array.from({ length: size }, (_, key) => key);
	return (
		map.get(1) === "int32 one" &&
		map.get(2) === "integral two" &&
		map.get(INT32_MAX) === "integral " + INT32_MAX &&
		map.get(INT32_MIN) === "integral " + INT32_MIN &&
		map.get(2 ** 31) === "above again" &&
		map.get(NaN) === "nan again" &&
		map.size === size + 4 &&
		keysOf(map) === keys.concat([INT32_MAX, INT32_MIN, 2 ** 31, NaN]).join(",")
	);
}
check("hinted updates of hashed storage", hintedUpdates(16));
check("hinted updates of small storage", hintedUpdates(3));

function switchingMidLoop(map, set) {
	let sum = 0;
	for (let i = 0; i < 48; i++) {
		if (i === 16) {
			map.set("text", 0);
			set.add("text");
		}
		if (i === 32) {
			map.set(0.25, 0);
			set.add(0.25);
		}
		const key = i & 15;
		sum += map.get(key);
		map.set(key, map.get(key) + 1);
		if (set.has(key)) sum += 1000;
		set.add(key + 100);
	}
	return sum;
}
{
	const map = int32Map(16);
	const set = int32Set(16);
	const sum = switchingMidLoop(map, set);
	check("storage switches mid-loop", sum === 3 * 240 + 16 * 3 + 48 * 1000);
	check(
		"switched map contents",
		map.size === 18 && map.get("text") === 0 && map.get(15) === 33,
	);
	check(
		"switched set contents",
		set.size === 34 && set.has("text") && set.has(115) && set.has(0.25),
	);
	check(
		"switched iteration order",
		keysOf(map).endsWith("14,15,text,0.25") && keysOf(set).startsWith("0,1,2"),
	);
}

function deleteAndReadd(map, set) {
	check("hint setup", map.get(5) === 10 && map.has(5));
	check("delete", map.delete(5) && set.delete(5) && !map.delete(5) && !set.delete(5));
	check(
		"deleted keys are absent",
		map.get(5) === undefined &&
			!map.has(5) &&
			!set.has(5) &&
			map.size === 15 &&
			set.size === 15,
	);
	map.set(5, "again");
	set.add(5);
	check("re-add appends", keysOf(map).endsWith(",15,5") && keysOf(set).endsWith(",15,5"));
	check(
		"re-added value",
		map.get(5) === "again" && set.has(5) && map.size === 16 && set.size === 16,
	);
	for (let key = 0; key < 16; key++) {
		if (key !== 5) {
			map.delete(key);
			set.delete(key);
		}
	}
	check(
		"deleting all but one",
		map.size === 1 && set.size === 1 && map.get(5) === "again",
	);
	map.set(2, "two");
	set.add(2);
	check(
		"after compaction",
		keysOf(map) === "5,2" && keysOf(set) === "5,2" && !map.has(0),
	);
}
deleteAndReadd(int32Map(16), int32Set(16));

{
	const map = new Map([[7, "seven"]]);
	const iterator = map.entries();
	check("iterator setup", iterator.next().value[1] === "seven");
	map.set(8, "eight");
	map.set(7, "SEVEN");
	check(
		"set during iteration",
		iterator.next().value.join(":") === "8:eight" && iterator.next().done,
	);
	check("updated during iteration", map.get(7) === "SEVEN" && keysOf(map) === "7,8");
}

const marker = {};
const smallKeys = [-0, NaN, "0", marker];
const mixedSet = new Set(smallKeys);
const mixedMap = new Map(smallKeys.map((key) => [key, true]));
const mixedBigInt = BigInt("9876543210123456789");
for (const table of [mixedMap, mixedSet]) {
	check("canonical zero", table.has(0) && table.delete(0) && !table.has(-0));
	check("numeric string remains", table.has(String.fromCharCode(48)));
	check(
		"NaN and object identity",
		table.has(0 / 0) && table.has(marker) && !table.has({}),
	);
}
const bigKeys = [mixedBigInt, "big"];
check(
	"equal BigInts in a mixed table",
	new Set(bigKeys).has(mixedBigInt + 0n) &&
		new Map(bigKeys.map((key) => [key, true])).has(mixedBigInt + 0n),
);

if (typeof globalThis.__mal_reset_perf_stats === "function")
	globalThis.__mal_reset_perf_stats();
for (let i = 0; i < LOOKUPS; i++) {
	const key = i & 1 ? 0 : INT32_MAX;
	check(
		"numeric misses in a mixed table",
		!mixedSet.has(key) && !mixedMap.delete(key) && !mixedSet.delete(key),
	);
}

console.log("lookups per table: " + LOOKUPS);
console.log("collection-int32-keys PASS " + passed + "/" + passed);
