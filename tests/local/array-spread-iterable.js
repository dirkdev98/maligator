const checks = [];

function check(name, passed) {
	checks.push([name, passed]);
}

function throwsSame(expected, operation) {
	try {
		operation();
		return false;
	} catch (error) {
		return error === expected;
	}
}

const object = { value: 3 };
const ordinary = [...[1, object, 5]];
check(
	"ordinary packed copy",
	ordinary.join() === "1,[object Object],5" && ordinary[1] === object,
);

const holes = [...new Array(2)];
check(
	"holes become own undefined elements",
	holes.length === 2 && 0 in holes && 1 in holes && holes[0] === undefined,
);

const frozenEmpty = Object.freeze([]);
const frozenEmptyCopy = [...frozenEmpty];
const frozenEmptyFrom = Array.from(frozenEmpty);
check(
	"frozen empty source stays iterable",
	frozenEmptyCopy.length === 0 &&
		frozenEmptyCopy !== frozenEmpty &&
		frozenEmptyFrom.length === 0 &&
		frozenEmptyFrom !== frozenEmpty,
);

let frozenIteratorGets = 0;
const frozenObserved = [];
Object.defineProperty(frozenObserved, Symbol.iterator, {
	get() {
		frozenIteratorGets++;
		return Array.prototype.values;
	},
});
Object.freeze(frozenObserved);
check(
	"frozen empty iterator getter is observed",
	[...frozenObserved].length === 0 && frozenIteratorGets === 1,
);

let restGetterCalls = 0;
function installRestGetter() {
	Object.defineProperty(Array.prototype, "1", {
		configurable: true,
		get() {
			restGetterCalls++;
			return 41;
		},
	});
}
const restSource = [undefined, , 2];
let restValues;
try {
	const [_first = installRestGetter(), ...rest] = restSource;
	restValues = rest;
} finally {
	delete Array.prototype[1];
}
check(
	"array rest observes an indexed getter installed after iteration starts",
	restGetterCalls === 1 &&
		restValues.length === 2 &&
		restValues[0] === 41 &&
		restValues[1] === 2,
);

const arrayIteratorPrototype = Object.getPrototypeOf([][Symbol.iterator]());
const originalArrayIteratorNext = arrayIteratorPrototype.next;
let overriddenNextCalls = 0;
arrayIteratorPrototype.next = function () {
	overriddenNextCalls++;
	return overriddenNextCalls === 1 ? { value: 9, done: false } : { done: true };
};
const overriddenFrozenCopy = [...frozenEmpty];
arrayIteratorPrototype.next = originalArrayIteratorNext;
check(
	"frozen empty iterator protocol override is observed",
	overriddenFrozenCopy.join() === "9" && overriddenNextCalls === 2,
);

Object.defineProperty(Array.prototype, "0", {
	configurable: true,
	get() {
		return 41;
	},
});
const inheritedCopy = [...new Array(1)];
delete Array.prototype[0];
check("inherited indexed getter remains observable", inheritedCopy[0] === 41);

let iteratorGets = 0;
const observed = [7, 8];
Object.defineProperty(observed, Symbol.iterator, {
	configurable: true,
	get() {
		iteratorGets++;
		return Array.prototype.values;
	},
});
const observedCopy = [...observed];
check(
	"iterator getter is observed once",
	observedCopy.join() === "7,8" && iteratorGets === 1,
);

const poisonedSource = [11];
let prototypeSets = 0;
Object.defineProperty(Array.prototype, "0", {
	configurable: true,
	set() {
		prototypeSets++;
	},
});
const poisonedCopy = [...poisonedSource];
delete Array.prototype[0];
check(
	"spread defines own elements",
	prototypeSets === 0 && poisonedCopy[0] === 11 && poisonedCopy.hasOwnProperty("0"),
);

const arrayLikeFailure = {};
check(
	"array-like without iterator throws",
	(() => {
		try {
			const ignored = [...{ 0: 1, length: 1 }];
			return ignored === arrayLikeFailure;
		} catch (error) {
			return error instanceof TypeError;
		}
	})(),
);

let nextGets = 0;
const custom = {
	[Symbol.iterator]() {
		let index = 0;
		return {
			get next() {
				nextGets++;
				return () =>
					index < 3 ? { value: ++index, done: false } : { value: 0, done: true };
			},
		};
	},
};
check(
	"custom iterator drains in order",
	[...custom].join() === "1,2,3" && nextGets === 1,
);

const stepFailure = {};
let returnGets = 0;
const throwing = {
	[Symbol.iterator]() {
		return {
			next() {
				throw stepFailure;
			},
			get return() {
				returnGets++;
				return () => ({ done: true });
			},
		};
	},
};
check(
	"step failure propagates without closing",
	throwsSame(stepFailure, () => [...throwing]) && returnGets === 0,
);

check(
	"Set and astral string",
	[...new Set([2, 4])].join() === "2,4" && [..."A😀"].length === 2,
);

const records = Array.from({ length: 10 }, (_, index) => ({ index }));
const spreadMap = new Map(records.map((record) => [record.index, record]));
const denseValues = [...spreadMap.values()];
spreadMap.set(9, { index: 90 });
check(
	"spreading dense Map values preserves the original references",
	denseValues.length === records.length &&
		denseValues.every((value, index) => value === records[index]),
);

const advancedValues = spreadMap.values();
advancedValues.next();
spreadMap.delete(3);
spreadMap.set(10, undefined);
const advancedSpread = ["before", ...advancedValues, "after"];
check(
	"spread appends the remaining Map values and exhausts the cursor",
	advancedSpread.length === 11 &&
		advancedSpread[0] === "before" &&
		advancedSpread
			.slice(1, 9)
			.map((value) => value.index)
			.join() === "1,2,4,5,6,7,8,90" &&
		Object.hasOwn(advancedSpread, 9) &&
		advancedSpread[9] === undefined &&
		advancedSpread[10] === "after" &&
		advancedValues.next().done,
);

const customMembers = new Set([1, 2]).values();
const intrinsicNext = customMembers.next;
Object.defineProperty(customMembers, "next", {
	value() {
		const step = intrinsicNext.call(this);
		if (!step.done) step.value += 10;
		return step;
	},
});
check(
	"spread observes an overridden Set iterator next",
	[...customMembers].join() === "11,12",
);

const literalOrder = [];
const loggedIterable = {
	[Symbol.iterator]() {
		literalOrder.push("iterator");
		let index = 0;
		return {
			next() {
				literalOrder.push("next");
				return index < 2 ? { value: ++index, done: false } : { done: true };
			},
		};
	},
};
const note = (label, value) => {
	literalOrder.push(label);
	return value;
};
const ordered = [note("first", 0), ...note("source", loggedIterable), note("last", 9)];
check(
	"literal elements around a spread evaluate in source order",
	ordered.join() === "0,1,2,9" &&
		literalOrder.join() === "first,source,iterator,next,next,next,last",
);

const prefixFailure = {};
let sourceEvaluated = false;
check(
	"a throwing prefix element skips the spread source",
	throwsSame(prefixFailure, () => [
		(() => {
			throw prefixFailure;
		})(),
		...((sourceEvaluated = true), [1]),
	]) && !sourceEvaluated,
);

const counted = [5, 6];
const originalArrayIterator = Array.prototype[Symbol.iterator];
Array.prototype[Symbol.iterator] = function* () {
	yield "replaced";
};
const prefixedReplaced = [0, ...counted, 7];
Array.prototype[Symbol.iterator] = originalArrayIterator;
check(
	"prefixed spread observes a replaced Array iterator",
	prefixedReplaced.join() === "0,replaced,7",
);

let prefixedNextCalls = 0;
arrayIteratorPrototype.next = function () {
	prefixedNextCalls++;
	return prefixedNextCalls === 1 ? { value: "next", done: false } : { done: true };
};
const prefixedNext = [0, ...counted, 7];
arrayIteratorPrototype.next = originalArrayIteratorNext;
check(
	"prefixed spread observes a replaced iterator next",
	prefixedNext.join() === "0,next,7" && prefixedNextCalls === 2,
);

const ownIterator = [1, 2];
ownIterator[Symbol.iterator] = function* () {
	yield "own";
};
check("prefixed spread uses an own iterator", [0, ...ownIterator].join() === "0,own");

Object.defineProperty(Array.prototype, "0", {
	configurable: true,
	get() {
		return 41;
	},
});
const prefixedInherited = [0, ...new Array(1)];
delete Array.prototype[0];
check("prefixed spread reads an inherited index", prefixedInherited.join() === "0,41");

const long = Array.from({ length: 20 }, (_, index) => index);
const longLiteral = [{ tag: "a" }, { tag: "b" }, ...long, { tag: "z" }];
check(
	"long prefixed source keeps every element",
	longLiteral.length === 23 &&
		longLiteral[0].tag === "a" &&
		longLiteral[1].tag === "b" &&
		longLiteral[21] === 19 &&
		longLiteral[22].tag === "z",
);

function* generated(count) {
	for (let index = 0; index < count; index++) yield { index, padding: new Array(64) };
}
const generatedLiteral = [{ tag: "head" }, ...generated(200), { tag: "tail" }];
check(
	"prefix objects survive allocation while a generator spreads",
	generatedLiteral.length === 202 &&
		generatedLiteral[0].tag === "head" &&
		generatedLiteral[200].index === 199 &&
		generatedLiteral[201].tag === "tail",
);

const holeBefore = [, ...[1]];
const trailingHoles = [...[1], , ,];
const innerHole = [...[1], , 2];
const holeBeforeEmpty = [1, , ...[]];
const spreadHoleEmpty = [...[1], , ...[]];
check(
	"holes around a spread keep their positions",
	holeBefore.length === 2 &&
		!(0 in holeBefore) &&
		trailingHoles.length === 3 &&
		!(1 in trailingHoles) &&
		innerHole.length === 3 &&
		!(1 in innerHole) &&
		innerHole[2] === 2,
);
check(
	"a hole before an empty spread still counts in the length",
	holeBeforeEmpty.length === 2 &&
		!(1 in holeBeforeEmpty) &&
		spreadHoleEmpty.length === 2 &&
		[, ...[]].length === 1,
);

check(
	"prefixed collection and string sources iterate",
	[0, ...new Set([2, 4]), 5].join() === "0,2,4,5" &&
		[0, ...new Map([[1, 2]])][1].join() === "1,2" &&
		[0, ..."A😀"].length === 3,
);

check(
	"several spreads append in order",
	[1, ...[2, 3], 4, ...new Set([5]), 6].join() === "1,2,3,4,5,6",
);

const growing = [1, 2];
let growingSteps = 0;
growing[Symbol.iterator] = function () {
	let index = 0;
	return {
		next: () => {
			growingSteps++;
			if (index === 0) growing.push(3);
			return index < growing.length
				? { value: growing[index++], done: false }
				: { done: true };
		},
	};
};
check(
	"elements after a spread evaluate after it drains",
	[0, ...growing, growing.length].join() === "0,1,2,3,3" && growingSteps === 4,
);

for (const [name, passed] of checks) {
	if (!passed) console.log("FAIL: " + name);
}
console.log(
	"array-spread-iterable PASS " +
		checks.filter(([, passed]) => passed).length +
		"/" +
		checks.length,
);
