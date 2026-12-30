"use strict";

const results = [];
function check(name, ok) {
	results.push([name, ok]);
}

function join(iterable) {
	let seen = "";
	for (const value of iterable) seen += value + ",";
	return seen;
}

function walkSet(edit) {
	const values = new Set([1, 2, 3]);
	let seen = "";
	for (const key of values) {
		seen += key + ",";
		if (key === 1) edit(values);
	}
	return seen;
}

function growWhileIterating(values) {
	let seen = "";
	for (const value of values) {
		seen += value + ",";
		if (value < 4) values.add(value + 10);
	}
	return seen;
}

function readdAtEnd() {
	const values = new Set(["a", "b", "c"]);
	let seen = "";
	for (const value of values) {
		seen += value;
		if (seen === "a") {
			values.delete("b");
			values.delete("a");
			values.add("a");
		}
	}
	return seen;
}

function clearWhileIterating() {
	const values = new Set([1, 2, 3]);
	let seen = "";
	for (const value of values) {
		seen += value + ",";
		if (value === 1) {
			values.clear();
			values.add(7);
		}
	}
	return seen + values.size;
}

// Deleting most members would compact unpinned storage and renumber the cursor.
function compactWhileIterating() {
	const values = new Set();
	for (let i = 0; i < 200; i++) values.add(i);
	let seen = 0;
	let count = 0;
	for (const value of values) {
		seen += value;
		count++;
		if (value === 10) for (let i = 11; i < 190; i++) values.delete(i);
	}
	return seen + ":" + count + ":" + values.size;
}

function nestedIndependent() {
	const values = new Set([1, 2, 3]);
	let seen = "";
	for (const outer of values) {
		for (const inner of values) {
			seen += outer + "" + inner + " ";
			if (inner === 2) break;
		}
		if (outer === 2) values.delete(3);
	}
	return seen;
}

function firstAbove(values, limit) {
	for (const value of values) {
		if (value > limit) return value;
	}
	return -1;
}

function collectUntilThrow(values) {
	let seen = "";
	try {
		for (const value of values) {
			if (value === "stop") throw new Error("stop");
			seen += value;
		}
	} catch (error) {
		seen += error.message;
	}
	return seen;
}

function labeledContinue(values) {
	let seen = "";
	outer: for (let round = 0; round < 3; round++) {
		for (const value of values) {
			if (value === round) continue outer;
			seen += value;
		}
	}
	return seen;
}

function churnAfterEarlyExits() {
	const values = new Set();
	for (let i = 0; i < 64; i++) values.add(i);
	values.add("stop");
	for (let round = 0; round < 50; round++) {
		firstAbove(values, 1);
		labeledContinue(values);
		collectUntilThrow(values);
	}
	values.delete("stop");
	for (let i = 0; i < 60; i++) values.delete(i);
	for (let i = 100; i < 110; i++) values.add(i);
	return join(values);
}

function mapEntries(map) {
	const entries = [];
	for (const entry of map) entries.push(entry);
	return entries;
}

function mapPairs(map) {
	let seen = "";
	for (const [key, value] of map) seen += key + "=" + value + ";";
	return seen;
}

function mapGrowAndDelete() {
	const map = new Map([
		["a", 1],
		["b", 2],
		["c", 3],
	]);
	let seen = "";
	for (const [key, value] of map) {
		seen += key + value;
		if (key === "a") {
			map.delete("b");
			map.set("d", 4);
		}
	}
	return seen;
}

function mapBreak(map) {
	for (const [key] of map) {
		if (key === "b") return key;
	}
	return "none";
}

check("set values", join(new Set([3, 1, 2])) === "3,1,2,");
check("empty set", join(new Set()) === "");
check("set delete before reach", walkSet(() => {}) === "1,2,3,");
check("set delete next", walkSet((values) => values.delete(2)) === "1,3,");
check("set add during iteration", growWhileIterating(new Set([1, 2])) === "1,2,11,12,");
check("set grow from empty storage", growWhileIterating(new Set()) === "");
check("set delete then re-add at end", readdAtEnd() === "aca");
check("set clear during iteration", clearWhileIterating() === "1,7,1");
check(
	"set compaction during iteration",
	compactWhileIterating() === 55 + 190 * 10 + 45 + ":21:21",
);
check("nested iterations stay independent", nestedIndependent() === "11 12 21 22 ");
check("return exit", firstAbove(new Set([1, 5, 9]), 4) === 5);
check("throw exit", collectUntilThrow(new Set(["a", "b", "stop", "c"])) === "abstop");
check("labeled continue exit", labeledContinue(new Set([5, 0, 1, 2])) === "550501");
check(
	"collection remains iterable after repeated early exits and mutation",
	churnAfterEarlyExits() === "60,61,62,63,100,101,102,103,104,105,106,107,108,109,",
);
const entries = mapEntries(
	new Map([
		[1, "x"],
		[2, "y"],
	]),
);
check("map entries are pairs", JSON.stringify(entries) === '[[1,"x"],[2,"y"]]');
check(
	"map entries are fresh arrays",
	entries[0] !== entries[1] && Array.isArray(entries[0]),
);
entries[0][0] = 9;
check("map entries do not alias", entries[1][0] === 2);
check(
	"map pair destructuring",
	mapPairs(
		new Map([
			["k", 1],
			["j", 2],
		]),
	) === "k=1;j=2;",
);
check("map delete and set during iteration", mapGrowAndDelete() === "a1c3d4");
check(
	"map return exit",
	mapBreak(
		new Map([
			["a", 1],
			["b", 2],
		]),
	) === "b",
);

class TaggedSet extends Set {
	*[Symbol.iterator]() {
		yield "tagged";
	}
}
check("subclass iterator", join(new TaggedSet([1, 2])) === "tagged,");
class PlainSet extends Set {}
check("subclass without own iterator", join(new PlainSet([4, 5])) === "4,5,");
class BaseMap extends Map {}
class DerivedMap extends BaseMap {}
const derivedMap = new DerivedMap([["entry", 1]]);
const initialPairs = mapPairs(derivedMap);
let iteratorReceiver;
Object.defineProperty(BaseMap.prototype, Symbol.iterator, {
	configurable: true,
	get() {
		iteratorReceiver = this;
		return function* () {
			yield ["getter", 2];
		};
	},
});
check(
	"Map iteration observes an iterator getter added to an intermediate prototype",
	initialPairs === "entry=1;" &&
		mapPairs(derivedMap) === "getter=2;" &&
		iteratorReceiver === derivedMap,
);
delete BaseMap.prototype[Symbol.iterator];
const ownIterator = new Set([1, 2]);
ownIterator[Symbol.iterator] = function* () {
	yield "own";
};
check("own iterator", join(ownIterator) === "own,");

function* yieldMembers(values) {
	for (const value of values) yield value;
}
const suspended = yieldMembers(new Set([1, 2, 3]));
suspended.next();
suspended.return();
check("generator loop", [...yieldMembers(new Set([1, 2]))].join(",") === "1,2");

let churn = 0;
for (let round = 0; round < 2000; round++) churn += join(new Set([round, 1])).length;
check("allocation churn", churn > 0);

// A `return` added while a loop runs is looked up by its close.
function closeObservesReturn() {
	const values = new Set([10, 20, 30]);
	const prototype = Object.getPrototypeOf(new Set().values());
	let seen = "";
	for (const value of values) {
		seen += value + ",";
		if (value === 20) {
			prototype.return = function () {
				seen += "return:" + Object.prototype.toString.call(this) + ":";
				const next = this.next();
				seen += next.value;
				return {};
			};
			break;
		}
	}
	delete prototype.return;
	return seen;
}
check(
	"close materializes the iterator state",
	closeObservesReturn() === "10,20,return:[object Set Iterator]:30",
);

const setIteratorPrototype = Object.getPrototypeOf(new Set().values());
const intrinsicNext = setIteratorPrototype.next;
setIteratorPrototype.next = function () {
	const result = intrinsicNext.call(this);
	if (!result.done) result.value = "patched" + result.value;
	return result;
};
check("patched set iterator next", join(new Set([1])) === "patched1,");
setIteratorPrototype.next = intrinsicNext;
const intrinsicIterator = Set.prototype[Symbol.iterator];
Set.prototype[Symbol.iterator] = function* () {
	yield "replaced";
};
check("patched Set.prototype iterator", join(new Set([1])) === "replaced,");
Set.prototype[Symbol.iterator] = intrinsicIterator;
check("loops after the protector breaks", join(new Set([5, 6])) === "5,6,");

let passed = 0;
for (const [name, ok] of results) {
	if (ok) passed++;
	else console.log("FAIL: " + name);
}
console.log("RESULT " + passed + "/" + results.length);
