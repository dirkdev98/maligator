"use strict";
// Closure creation across capture layouts, and the function properties every
// closure must expose exactly as the spec creates them.
const lines = [];
const show = (label, value) => lines.push(`${label}: ${JSON.stringify(value)}`);
const describe = (target, key) => {
	const { writable, enumerable, configurable, value } = Object.getOwnPropertyDescriptor(
		target,
		key,
	);
	return { writable, enumerable, configurable, type: typeof value };
};

function makeConstructor(seed) {
	return function Made(a, b) {
		this.total = seed + a + b;
	};
}

// The first closure of a definition prepares what later closures reuse, so the
// checks below observe closures created after it.
makeConstructor(0);

const made = makeConstructor(1);
show("keys before prototype", Reflect.ownKeys(made));
show("name and length", [
	made.name,
	made.length,
	describe(made, "name"),
	describe(made, "length"),
]);
const prototype = made.prototype;
show("keys after prototype", Reflect.ownKeys(made));
show("prototype identity", made.prototype === prototype);
show("prototype descriptor", describe(made, "prototype"));
show("constructor back reference", prototype.constructor === made);
show("constructor descriptor", describe(prototype, "constructor"));
show("prototype keys", Reflect.ownKeys(prototype));
show("prototype parent", Object.getPrototypeOf(prototype) === Object.prototype);

const Constructed = makeConstructor(3);
const instance = new Constructed(1, 2);
show("construct before prototype read", [
	instance.total,
	Object.getPrototypeOf(instance) === Constructed.prototype,
	instance instanceof Constructed,
	instance instanceof makeConstructor(3),
]);

function noCaptures(count) {
	const closures = [];
	for (let i = 0; i < count; i++) closures.push(() => 7);
	return closures;
}

function singleOwner(count) {
	let total = 0;
	const closures = [];
	for (let i = 0; i < count; i++) {
		total += i;
		closures.push(() => total);
	}
	return closures;
}

function consecutiveOwners(count) {
	let outer = 1;
	const inner = (k) => {
		let local = k;
		local += 1;
		return () => outer + local;
	};
	const closures = [];
	for (let i = 0; i < count; i++) {
		outer += 1;
		closures.push(inner(i));
	}
	return closures;
}

function copiedValues(count) {
	const a = count * 2;
	const b = { label: "b" };
	const survivors = [];
	for (let i = 0; i < count; i++) {
		const closure = () => `${a}:${b.label}`;
		if (i % 2 === 0) survivors.push(closure);
	}
	// Later closures take the cells a collection freed between the survivors.
	const refills = [];
	for (let i = 0; i < count; i++) refills.push(() => `${b.label}:${a}`);
	return [...survivors, ...refills];
}

function sparseValues(count) {
	const kept = { value: count };
	const other = count + 1;
	let changed = 0;
	const closures = [];
	const touch = () => {
		changed += other;
	};
	for (let i = 0; i < count; i++) closures.push(() => kept.value);
	touch();
	return [closures, changed];
}

function perIteration(count) {
	const closures = [];
	for (let i = 0; i < count; i++)
		closures.push(function read() {
			return i;
		});
	return closures;
}

function mutableIterationReaders() {
	let offset = 0;
	const readers = [];
	for (let index = 0; index < 3; index++) {
		readers.push({
			read: () => offset + index,
			increment: () => ++index,
		});
	}
	const initial = readers.map(({ read }) => read());
	offset = 10;
	readers[0].increment();
	readers[2].increment();
	return [initial, readers.map(({ read }) => read())];
}

function nestedLoopOwners() {
	const readers = [];
	outer: for (let i = 0; i < 3; i++) {
		for (let j = 0; j < 3; j++) {
			readers.push(() => i * 10 + j);
			if (i === 1 && j === 1) break outer;
		}
	}
	return readers.map((read) => read());
}

function unorderedOwners(a) {
	return function inner(b) {
		const readers = [];
		for (let i = 0; i < 2; i++) {
			for (let j = 0; j < 2; j++) readers.push(() => a + b * 10 + i * 100);
			a++;
		}
		return readers.map((read) => read());
	};
}

function separatedOwners(count) {
	let calls = 0;
	const make = () => {
		let i = 0;
		return () => (calls++, ++i);
	};
	const counters = [];
	for (let n = 0; n < count; n++) counters.push(make());
	counters[0]();
	return [sum(counters), calls, hoisted()];
	function hoisted() {
		return calls;
	}
}

const rounds = 4000;
const sum = (fns) => fns.reduce((total, fn) => total + fn(), 0);
show("no captures", sum(noCaptures(rounds)));
show("single owner", sum(singleOwner(rounds)));
show("consecutive owners", sum(consecutiveOwners(rounds)));
show("copied values", [
	...new Set(copiedValues(rounds).map((fn) => `${fn()} ${fn.name}`)),
]);
const [sparse, changed] = sparseValues(rounds);
show("sparse values", [sum(sparse), changed]);
const iterations = perIteration(rounds);
show("per iteration", [sum(iterations), iterations[17].name, iterations[17].length]);
show("mutable iteration readers", mutableIterationReaders());
show("nested loop owners", nestedLoopOwners());
show("unordered owners", unorderedOwners(1)(2));
show("separated owners", separatedOwners(rounds));
show(
	"prototype per closure",
	new Set(iterations.slice(0, 64).map((fn) => fn.prototype)).size,
);
console.log(lines.join("\n"));
