"use strict";

// Which iteration a subclass has can change between two loops over the same object.
class Pairs extends Map {
	total() {
		let sum = 0;
		for (const [, value] of this) sum += value;
		return sum;
	}
}
class More extends Pairs {}
class Members extends Set {
	list() {
		const found = [];
		for (const member of this) found.push(member);
		return found.join();
	}
}
function keysOf(collection) {
	const found = [];
	for (const entry of collection) found.push(Array.isArray(entry) ? entry[0] : entry);
	return found.join();
}
const entries = [
	["a", 1],
	["b", 2],
];
const pairs = new Pairs(entries);
const more = new More(entries);
const members = new Members(["x", "y"]);

const dense = new Set();
dense.add("a");
dense.add("b");
dense.add("c");
const fromDense = Array.from(dense);
const spreadDense = ["first", ...dense, "last"];
const cursor = dense.values();
cursor.next();
dense.delete("b");
dense.add("d");
console.log(
	fromDense.join(),
	spreadDense.join(),
	Array.from(cursor).join(),
	[...dense].join(),
);

const numeric = new Set([-0, NaN, 1, 2, 3]);
const [zero, nan] = Array.from(numeric);
console.log(Object.is(zero, 0), Number.isNaN(nan));
const mapped = new Map();
mapped.set("a", { value: 1 });
mapped.set("b", { value: 2 });
const copied = [...mapped.values()];
mapped.clear();
console.log(copied.map(({ value }) => value).join());

function show(label) {
	const answers = [];
	for (let round = 0; round < 3; round++)
		answers.push(
			[keysOf(pairs), keysOf(more), keysOf(members), members.list(), pairs.total()].join(
				" ",
			),
		);
	console.log(label, new Set(answers).size === 1 ? answers[0] : answers);
}

show("plain");
Pairs.prototype.extra = true;
show("another member");
Pairs.prototype[Symbol.iterator] = function* () {
	yield ["own", 10];
};
show("own iteration");
delete Pairs.prototype[Symbol.iterator];
show("without it again");
Object.defineProperty(More.prototype, Symbol.iterator, {
	configurable: true,
	get() {
		return () => [["getter", 5]].values();
	},
});
show("a getter in between");
delete More.prototype[Symbol.iterator];
more[Symbol.iterator] = () => [["instance", 6]].values();
show("on the instance");
delete more[Symbol.iterator];

// A Map under the class of a Set has neither protocol by default.
const stray = Object.setPrototypeOf(new Map(entries), Members.prototype);
for (let round = 0; round < 2; round++) {
	show("before the stray one");
	try {
		console.log(keysOf(stray));
	} catch (error) {
		console.log(error.constructor.name);
	}
}
Object.setPrototypeOf(Pairs.prototype, {
	[Symbol.iterator]: () => [["moved", 7]].values(),
});
console.log(keysOf(pairs), keysOf(more));
Object.setPrototypeOf(Pairs.prototype, Map.prototype);
show("back");

// The address of a class that is gone can become that of another.
function iterateOnce(own) {
	class Passing extends Map {}
	if (own) Passing.prototype[Symbol.iterator] = () => [["passing", 1]].values();
	return keysOf(new Passing(entries));
}
const seen = new Set();
for (let round = 0; round < 3000; round++)
	seen.add(`${round % 2}${iterateOnce(round % 2 === 1)}`);
console.log([...seen].join(" "));

const add = Object.getOwnPropertyDescriptor(Set.prototype, "add");
Object.defineProperty(Set.prototype, "add", {
	configurable: true,
	get() {
		throw new Error("empty Set read the adder");
	},
});
try {
	console.log(new Set().size, new Members().size);
} finally {
	Object.defineProperty(Set.prototype, "add", add);
}
