"use strict";
// A for-of over an array literal nothing else reads iterates its elements without the
// array or its iterator; every exit, binding and evaluation order stays as written.
const lines = [];
const show = (label, value) => lines.push(`${label}: ${value}`);

function sum(a, b, c) {
	let total = 0;
	for (const value of [a, b, c]) total += value;
	return total;
}
let accumulated = 0;
for (let round = 0; round < 2000; round++) accumulated += sum(round, 1, 2);
show("sum", accumulated);

function mixed(text) {
	let out = "";
	for (const part of [text, "-", text, 7, null]) out += part;
	return out;
}
show("mixed elements", mixed("x"));

function count(value) {
	let visits = 0;
	for (const _ of [value, value, value]) visits++;
	return visits;
}
show("unused binding", count(1));

function exits(limit) {
	const seen = [];
	outer: for (const row of [1, 2, 3]) {
		for (const column of [10, 20, 30, 40]) {
			if (column === 30) continue outer;
			if (row * column > limit) break outer;
			if (column === 10 && row === 2) continue;
			seen.push(row * column);
		}
	}
	return seen.join(",");
}
show("labeled exits", `${exits(1000)} | ${exits(25)}`);

function find(target) {
	for (const value of ["a", "b", "c", "d"])
		if (value === target) return value.toUpperCase();
	return "none";
}
show("return", ["a", "c", "z"].map(find).join(","));

function firstAbove(limit, a, b, c) {
	let found = -1;
	for (const value of [a, b, c]) {
		if (value > limit) {
			found = value;
			break;
		}
	}
	return found;
}
show("break", [firstAbove(1, 0, 2, 3), firstAbove(5, 0, 2, 3)].join(","));

function requireNonNegative(a, b) {
	for (const value of [a, b]) if (value < 0) throw new RangeError(`negative ${value}`);
	return "ok";
}
const checked = [];
for (const [a, b] of [
	[1, 2],
	[3, -4],
]) {
	try {
		checked.push(requireNonNegative(a, b));
	} catch (error) {
		checked.push(error.message);
	}
}
show("throw out of the loop", checked.join(","));

function throwMidway() {
	const visited = [];
	try {
		for (const value of [1, 2, 3]) {
			visited.push(value);
			if (value === 2) throw new RangeError(`stop at ${value}`);
		}
	} catch (error) {
		visited.push(error.message);
	}
	return visited.join(",");
}
show("throw", throwMidway());

function recover(a, b, c) {
	let out = "";
	for (const value of [a, b, c]) {
		try {
			out += value.toFixed(1);
		} catch (error) {
			out += `!${typeof value}`;
		}
	}
	return out;
}
show("catch reads the element", recover(1, Symbol("skip"), 2));

function order() {
	const log = [];
	const tag = (label) => {
		log.push(label);
		return label;
	};
	for (const value of [tag("a"), tag("b"), tag("c")]) log.push(`body ${value}`);
	return log.join(",");
}
show("evaluation order", order());

function elementThrows() {
	const log = [];
	try {
		for (const value of [1, (log.push("second"), JSON.parse("{")), 3]) log.push(value);
	} catch (error) {
		log.push(error.name);
	}
	return log.join(",");
}
show("element throws", elementThrows());

function closures() {
	const readers = [];
	for (const value of [1, 2, 3]) readers.push(() => value);
	return readers.map((read) => read()).join(",");
}
show("per-iteration bindings", closures());

function destructure() {
	let out = "";
	for (const [key, value] of [
		["a", 1],
		["b", 2],
	])
		out += key + value;
	for (const { x = 5 } of [{ x: 1 }, {}]) out += x;
	return out;
}
show("destructuring", destructure());

function escaped() {
	const items = [1, 2, 3];
	const seen = [];
	for (const value of items) {
		seen.push(value);
		if (value === 1) items[1] = 20;
		if (value === 20) items.push(4);
	}
	return seen.join(",");
}
show("escaped array mutated", escaped());

function holes() {
	const seen = [];
	for (const value of [1, , 3]) seen.push(String(value));
	return seen.join(",");
}
show("holes", holes());

function spread(rest) {
	const seen = [];
	for (const value of [0, ...rest, 9]) seen.push(value);
	return seen.join(",");
}
show("spread", spread([4, 5]));

function lengths() {
	let total = 0;
	for (const value of [1, 2, 3, 4, 5, 6, 7, 8]) total += value;
	for (const value of [1, 2, 3, 4, 5, 6, 7, 8, 9]) total += value * 100;
	for (const value of [7]) total += value * 10000;
	return total;
}
show("literal lengths", lengths());

function* produce(first) {
	for (const value of [first, first + 1]) yield value;
}
show("generator", [...produce(3)].join(","));

function shared() {
	const a = { n: 1 };
	const b = { n: 2 };
	const seen = [];
	for (const value of [a, b, a]) {
		value.n++;
		seen.push(value.n);
	}
	return seen.join(",");
}
show("shared elements", shared());

function readWords(view, little) {
	let out = 0;
	for (const offset of [0, 4]) out += view.getUint32(offset, little);
	return out;
}
function attempt(read) {
	try {
		return read();
	} catch (error) {
		return error.name;
	}
}
const resizable = new ArrayBuffer(8, { maxByteLength: 16 });
new Uint8Array(resizable).set([1, 2, 3, 4, 5, 6, 7, 8]);
const words = new DataView(resizable);
const wordReads = [];
for (let round = 0; round < 200; round++) {
	if (round === 50) resizable.resize(6);
	if (round === 100) resizable.resize(16);
	if (round === 150) resizable.transfer();
	wordReads.push(attempt(() => `${readWords(words, true)}/${readWords(words, false)}`));
}
show(
	"DataView reads across resize and detach",
	wordReads
		.filter((value, index) => index === 0 || value !== wordReads[index - 1])
		.join(","),
);

function churn() {
	let total = 0;
	for (let round = 0; round < 300; round++) {
		for (const value of [{ n: round }, `s${round}`, [round, round + 1], { n: 1 }]) {
			const garbage = new Array(64).fill(round);
			total +=
				(typeof value === "string" ? value.length : (value.n ?? value[1])) +
				garbage.length;
		}
	}
	return total;
}
show("heap elements across collections", churn());

console.log(lines.join("\n"));

function unpack(make) {
	const {
		list: [first, , third, missing],
	} = { list: [make(1), make(2), make(3)] };
	return [first, third, missing].join("/");
}
const visits = [];
console.log(
	unpack((n) => (visits.push(n), n * 2)),
	visits.join(""),
);
