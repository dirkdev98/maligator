"use strict";
// A generator that is consumed at once reaches its first yield while its object is being made.
const kept = [];
function* few(first, second) {
	const received = yield first;
	yield [received, second];
	return "end";
}
function* many(seed) {
	const a = { seed },
		b = [seed],
		c = `${seed}c`,
		d = seed + 0.5,
		e = { a, b },
		f = seed * 2,
		g = `${seed}g`,
		h = [e];
	const i = { h },
		j = seed - 1,
		k = `${seed}k`,
		l = [i],
		m = { l },
		n = seed ** 2,
		o = [m],
		p = { o };
	yield a;
	yield [
		a.seed,
		b[0],
		c,
		d,
		e.b === b,
		f,
		g,
		h[0] === e,
		i.h === h,
		j,
		k,
		l[0] === i,
		m.l === l,
		n,
		o[0] === m,
		p.o === o,
	].join();
}
function* outer(seed) {
	yield "before";
	const result = yield* few({ seed }, seed);
	yield* many(seed);
	yield* [];
	yield result;
}
const describe = (value) =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? `{${value.seed}}`
		: String(value);

for (let round = 0; round < 300; round++) {
	const parts = [];
	for (const part of outer(round)) parts.push(part);
	if (round % 50 === 0) kept.push(parts);
}
for (const parts of kept) console.log(parts.map(describe).join(" | "));

// One that stops after its first value keeps its variables for whoever goes on later.
const paused = [];
for (let round = 0; round < 50; round++) {
	const generator = many(round);
	for (const first of { [Symbol.iterator]: () => ({ next: () => generator.next() }) }) {
		paused.push([generator, first]);
		break;
	}
}
for (let turn = 0; turn < 5000; turn++) kept[0] = { turn };
console.log(
	paused.every(
		([generator, first], at) =>
			first.seed === at && generator.next().value.startsWith(`${at},${at},${at}c,`),
	),
);

class Tree {
	constructor(value, ...children) {
		this.value = value;
		this.children = children;
	}
	*[Symbol.iterator]() {
		yield this.value;
		for (const child of this.children) yield* child;
	}
}
console.log([...new Tree(1, new Tree(2, new Tree(3)), new Tree(4))].join());

// The prototype of the function decides what the consumer finds.
function* own() {
	yield 1;
	yield 2;
}
const collect = () => {
	const values = [];
	for (const value of own()) values.push(value);
	return values.join();
};
console.log(collect());
own.prototype = null;
console.log(collect());
own.prototype = Object.create(Object.getPrototypeOf(function* () {}.prototype ?? {}), {
	[Symbol.iterator]: { value: () => ["replaced"][Symbol.iterator]() },
});
console.log(collect());
own.prototype = { next: () => ({ done: true }) };
try {
	console.log(collect());
} catch (error) {
	console.log(error.name);
}
function* fails() {
	try {
		yield 1;
	} finally {
		kept.length = 0;
	}
}
for (const value of fails()) {
	console.log(value, kept.length > 0);
	break;
}
console.log(kept.length);
const sync = own.call(undefined);
console.log(Object.prototype.toString.call(sync), sync instanceof own);
