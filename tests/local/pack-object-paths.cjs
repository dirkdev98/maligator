"use strict";

const collect = globalThis.__mal_collect_garbage ?? globalThis.gc ?? (() => {});

function errorName(run) {
	try {
		return run();
	} catch (error) {
		return error.name;
	}
}

function assignBeforeInitialization() {
	write();
	let value = 1;
	function write() {
		value = 2;
	}
	return value;
}

function readB(object) {
	return object.b;
}

function writeB(object, value) {
	object.b = value;
}

class Fields {
	a;
	b;
	c;
	constructor(seed) {
		this.a = seed;
		this.b = seed + 1;
	}
}

function storageKinds() {
	const compact = { a: 1, b: 2 };
	const external = {};
	external.a = 10;
	external.b = 20;
	const embedded = { a: 100, b: 200 };
	embedded.c = 300;
	const instances = [new Fields(1), new Fields(5)];
	const reads = [];
	for (let round = 0; round < 3; round++)
		for (const object of [compact, external, embedded, ...instances])
			reads.push(readB(object));
	for (const object of [compact, external, embedded, ...instances]) writeB(object, 7);
	const numbers = [compact, external, embedded, ...instances].map(readB);
	const young = [compact, external, embedded, ...instances].map((object, index) => {
		writeB(object, { index });
		return object;
	});
	collect();
	return {
		reads,
		numbers,
		young: young.map((object) => readB(object).index),
	};
}

function prototypeStores() {
	const proto = {};
	proto.a = 1;
	proto.b = 2;
	const child = Object.create(proto);
	const plain = {};
	plain.a = 3;
	plain.b = 4;
	const before = [readB(child), readB(plain), readB(proto)];
	writeB(plain, 5);
	writeB(proto, 6);
	const afterProto = readB(child);
	writeB(child, 8);
	return {
		before,
		after: [afterProto, readB(plain), readB(proto), readB(child)],
		own: [Object.hasOwn(child, "b"), Object.hasOwn(proto, "b")],
	};
}

function lengthOf(value) {
	return value.length;
}

function stringLength() {
	const flat = "lantern";
	const joined = flat + " coast ".repeat(3);
	const sliced = joined.slice(2, 9);
	const surrogate = "tide \u{1F30A} moon";
	const values = [
		flat,
		joined,
		sliced,
		surrogate,
		"",
		[1, 2, 3],
		{ length: 7 },
		new String("wrapped"),
	];
	const reads = [];
	for (let round = 0; round < 3; round++)
		for (const value of values) reads.push(lengthOf(value));
	return {
		reads,
		others: [
			lengthOf(function three(a, b, c) {}),
			(function () {
				return lengthOf(arguments);
			})(1, 2),
			errorName(() => lengthOf(undefined)),
		],
	};
}

console.log(
	JSON.stringify({
		cellTemporalDeadZone: errorName(assignBeforeInitialization),
		storageKinds: storageKinds(),
		prototypeStores: prototypeStores(),
		stringLength: stringLength(),
	}),
);
