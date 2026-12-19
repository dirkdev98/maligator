// Arrays that never held a heap value let the collector skip their element vectors, so
// every way an element can arrive must end that state. Each case stores fresh objects
// into arrays that have held only numbers, once while the arrays are young and once
// after they survived collections, then churns and checks that every stored object is
// still intact.

let passed = 0;
function ok(name, cond) {
	if (!cond) {
		console.log("FAIL " + name);
		throw new Error("FAIL " + name);
	}
	passed++;
}

let sink = null;
function churn() {
	for (let round = 0; round < 4; round++) {
		const garbage = [];
		for (let i = 0; i < 2000; i++) garbage.push({ round, i });
		sink = garbage;
	}
	sink = null;
}

let serial = 0;
function item() {
	serial++;
	return { serial, check: serial * 7 };
}
function intact(value) {
	return value !== null && typeof value === "object" && value.check === value.serial * 7;
}
function allIntact(array, expected) {
	let count = 0;
	for (let i = 0; i < array.length; i++) {
		const value = array[i];
		if (typeof value === "object" && value !== null) {
			if (!intact(value)) return false;
			count++;
		}
	}
	return count === expected;
}

// A Map hides where the array came from, so the compiler cannot fold the builtins
// below into allocations of its own.
const hidden = new Map();
function numbers(count) {
	const array = [];
	for (let i = 0; i < count; i++) array.push(i * 1.5);
	hidden.set(0, array);
	return hidden.get(0);
}

// Each case receives a number-only array and returns the array that should now hold
// `expected` stored objects.
const CASES = [
	[
		"index overwrite",
		(a) => {
			a[1] = item();
			a[3] = item();
			return a;
		},
		2,
	],
	[
		"index append",
		(a) => {
			a[a.length] = item();
			return a;
		},
		1,
	],
	[
		"push",
		(a) => {
			a.push(item());
			return a;
		},
		1,
	],
	[
		"push many",
		(a) => {
			a.push(1, item(), item());
			return a;
		},
		2,
	],
	[
		"unshift",
		(a) => {
			a.unshift(item(), 2);
			return a;
		},
		1,
	],
	[
		"splice insert",
		(a) => {
			a.splice(1, 1, item(), item());
			return a;
		},
		2,
	],
	[
		"splice shifts below the scan frontier",
		(a) => {
			a[5] = item();
			a.splice(1, 3);
			return a;
		},
		1,
	],
	[
		"fill",
		(a) => {
			a.fill(item(), 2, 4);
			return a;
		},
		2,
	],
	[
		"sparse store",
		(a) => {
			a.length = 40;
			a[30] = item();
			return a;
		},
		1,
	],
	[
		"copyWithin",
		(a) => {
			a[0] = item();
			a.copyWithin(4, 0, 1);
			return a;
		},
		2,
	],
	[
		"reverse",
		(a) => {
			a[0] = item();
			a.reverse();
			return a;
		},
		1,
	],
	[
		"shift then push",
		(a) => {
			a.shift();
			a.push(item());
			return a;
		},
		1,
	],
	[
		"truncate then push",
		(a) => {
			a.length = 0;
			a.push(item());
			return a;
		},
		1,
	],
	[
		"define",
		(a) => {
			Object.defineProperty(a, 2, {
				value: item(),
				writable: true,
				enumerable: true,
				configurable: true,
			});
			return a;
		},
		1,
	],
	["concat", (a) => a.concat([item()], [1, item()]), 2],
	["concat value", (a) => a.concat(item()), 1],
	[
		"slice",
		(a) => {
			a[2] = item();
			return a.slice(1);
		},
		1,
	],
	["map", (a) => a.map((value, index) => (index === 1 ? item() : value)), 1],
	[
		"filter",
		(a) => {
			a[0] = item();
			return a.filter(() => true);
		},
		1,
	],
	["Array.from", (a) => Array.from(a, (value, index) => (index < 2 ? item() : value)), 2],
	["Array.of", () => Array.of(1, item(), 2), 1],
	["spread", (a) => [...a, item()], 1],
	[
		"rest",
		(a) => {
			const [, ...rest] = [0, ...a, item()];
			return rest;
		},
		1,
	],
	["toSpliced", (a) => a.toSpliced(0, 0, item()), 1],
	["with", (a) => a.with(0, item()), 1],
	[
		"toReversed",
		(a) => {
			a[0] = item();
			return a.toReversed();
		},
		1,
	],
	["flat", (a) => [a, [item()]].flat(), 1],
	[
		"sort by comparator",
		(a) => {
			a.push(item());
			return a.sort((left, right) =>
				typeof left === "object" ? 1 : typeof right === "object" ? -1 : left - right,
			);
		},
		1,
	],
];

// Every result stays reachable to the end, so each later collection that verifies the
// heap checks it again.
const retained = [];
function runCases(age) {
	for (const [name, store, expected] of CASES) {
		const arrays = [];
		for (let round = 0; round < 4; round++) arrays.push(numbers(8));
		if (age === "old") churn();
		const kept = arrays.map((array) => store(array));
		churn();
		ok(
			name + " (" + age + " array)",
			kept.every((array) => allIntact(array, expected)),
		);
		retained.push([name, kept, expected]);
	}
}

runCases("young");
runCases("old");

// A hole reads through the prototype chain, so sorting writes back an inherited object.
function inheritedHole() {
	const kept = [];
	const proto = Object.create(Array.prototype);
	for (let round = 0; round < 4; round++) {
		proto[1] = item();
		const array = [3, , 1];
		Object.setPrototypeOf(array, proto);
		churn();
		kept.push(array.sort((left, right) => (typeof left === "object" ? 1 : -1)));
	}
	delete proto[1];
	churn();
	churn();
	return kept.every((array) => allIntact(array, 1));
}
ok("sort fills a hole from the prototype", inheritedHole());
churn();
ok(
	"retained results",
	retained.every(([, kept, expected]) =>
		kept.every((array) => allIntact(array, expected)),
	),
);

console.log("gc-pointer-free-arrays PASS " + passed + "/" + passed);
