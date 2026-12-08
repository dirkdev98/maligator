"use strict";
const seed = process.argv.length;

function tally(read, rounds) {
	const totals = { number: 0, string: 0, bigint: 0, object: 0 };
	for (let i = 0; i < rounds; i++) {
		try {
			const result = read();
			totals[typeof result] += 1;
		} catch (error) {
			totals.object += error instanceof ReferenceError ? 100 : 1000;
		}
	}
	return JSON.stringify(totals);
}

function constArray() {
	const value = [seed, seed, seed];
	function read() {
		return value.length;
	}
	const before = tally(read, 4);
	value.length = 1;
	value.push(seed);
	return [before, tally(read, 4), value.length];
}

function replacedBinding() {
	let value = [seed];
	function read() {
		return value.length;
	}
	const before = tally(read, 2);
	value = { length: "seven" };
	const middle = tally(read, 2);
	value = { length: BigInt(seed) };
	return [before, middle, tally(read, 2)];
}

function proxiedArray() {
	const value = new Proxy([seed, seed], {
		get(target, key) {
			return key === "length" ? `len:${target.length}` : target[key];
		},
	});
	function read() {
		return value.length;
	}
	return [tally(read, 3), Array.isArray(value)];
}

function subclassedArray() {
	class Stack extends Array {}
	const value = new Stack();
	value.push(seed, seed);
	function read() {
		return value.length;
	}
	return [tally(read, 3), value.length];
}

function readBeforeInitialization() {
	function read() {
		return value.length;
	}
	const early = tally(read, 2);
	const value = [seed];
	return [early, tally(read, 2)];
}

console.log(JSON.stringify(constArray()));
console.log(JSON.stringify(replacedBinding()));
console.log(JSON.stringify(proxiedArray()));
console.log(JSON.stringify(subclassedArray()));
console.log(JSON.stringify(readBeforeInitialization()));
