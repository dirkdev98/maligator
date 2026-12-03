"use strict";

const results = [];
function check(name, ok) {
	results.push([name, ok]);
}

const even = Symbol("even");
const ArrayIteratorPrototype = Object.getPrototypeOf([][Symbol.iterator]());
const IteratorPrototype = Object.getPrototypeOf(ArrayIteratorPrototype);

function mapGroups(map) {
	return [...map]
		.map(
			([key, group]) => (Object.is(key, -0) ? "-0" : String(key)) + ":" + group.join(","),
		)
		.join("|");
}

function churn() {
	let total = 0;
	for (let round = 0; round < 2000; round++) {
		const groups = Map.groupBy([round, round + 1], (value) => (value & 1 ? "odd" : even));
		total += groups.get("odd")[0] + groups.size;
	}
	return total;
}

function liveLength() {
	const growing = [1, 2];
	const grown = Map.groupBy(growing, (value) => {
		if (growing.length < 5) growing.push(value * 10);
		return "all";
	});
	const shrinking = [1, 2, 3, 4];
	const shrunk = Object.groupBy(shrinking, (value, index) => {
		if (index === 0) shrinking.length = 2;
		return "all";
	});
	return grown.get("all").join(",") + ";" + shrunk.all.join(",");
}

function inheritedHoles() {
	const values = [1, , 3, , 5];
	const seen = Map.groupBy(values, (value, index) => {
		if (index === 2) {
			Object.defineProperty(Array.prototype, 3, {
				configurable: true,
				get() {
					return "inherited";
				},
			});
		}
		return "all";
	});
	delete Array.prototype[3];
	return seen.get("all").map(String).join(",");
}

function callbackThrowWithoutReturn() {
	const seen = [];
	try {
		Object.groupBy([1, 2, 3], (value) => {
			seen.push(value);
			if (value === 2) throw new RangeError("stop");
			return "all";
		});
	} catch (error) {
		seen.push(error.name);
	}
	return seen.join(",");
}

function keyCoercionThrow() {
	try {
		Object.groupBy([1], () => ({
			toString() {
				throw new SyntaxError("key");
			},
		}));
	} catch (error) {
		return error.name;
	}
	return "none";
}

function ownIterator() {
	const values = [1, 2, 3];
	values[Symbol.iterator] = function* () {
		yield "own";
	};
	return [...Map.groupBy(values, (value) => value).keys()].join(",");
}

function closeMaterializesIteratorState() {
	const seen = [];
	try {
		Map.groupBy([10, 20, 30, 40], (value) => {
			if (value === 20) {
				IteratorPrototype.return = function () {
					seen.push(Object.prototype.toString.call(this), this.next().value);
					return {};
				};
				throw new TypeError("late return");
			}
			return "all";
		});
	} catch (error) {
		seen.push(error.name);
	} finally {
		delete IteratorPrototype.return;
	}
	return seen.join(",");
}

function capturedNext() {
	const next = ArrayIteratorPrototype.next;
	let patchedCalls = 0;
	const midway = Map.groupBy([1, 2, 3], (value) => {
		if (value === 1) {
			ArrayIteratorPrototype.next = function () {
				patchedCalls++;
				return { done: true, value: undefined };
			};
		}
		return "all";
	});
	ArrayIteratorPrototype.next = function () {
		const result = next.call(this);
		if (!result.done) result.value *= 100;
		return result;
	};
	const patched = Object.groupBy([1, 2], () => "all");
	ArrayIteratorPrototype.next = next;
	return midway.get("all").join(",") + ";" + patchedCalls + ";" + patched.all.join(",");
}

check(
	"Map keys keep symbols, -0 normalization and SameValueZero",
	mapGroups(
		Map.groupBy([1, 2, 3, 4, 5], (value) => [-0, 0, NaN, even, "1"][value - 1]),
	) === "0:1,2|NaN:3|Symbol(even):4|1:5",
);
const keyObject = {};
check(
	"Map keeps object keys by identity",
	mapGroups(Map.groupBy([1, 2, 3], (value) => (value === 2 ? {} : keyObject))) ===
		"[object Object]:1,3|[object Object]:2",
);
const objectGroups = Object.groupBy([1, 2, 3, 4], (value, index) =>
	value & 1 ? -0 : index === 1 ? even : 1,
);
check(
	"Object keys become property keys",
	Object.getPrototypeOf(objectGroups) === null &&
		Reflect.ownKeys(objectGroups).map(String).join(",") === "0,1,Symbol(even)" &&
		objectGroups[0].join(",") === "1,3",
);
check("repeated small groupings", churn() === 2004000);
check("callbacks observe live length", liveLength() === "1,2,10,20,100;1,2");
check(
	"holes read inherited indexed getters",
	inheritedHoles() === "1,undefined,3,inherited,5",
);
check("callback throw closes quietly", callbackThrowWithoutReturn() === "1,2,RangeError");
check("key coercion throw propagates", keyCoercionThrow() === "SyntaxError");
check("own iterator is called", ownIterator() === "own");
check(
	"close materializes the iterator state",
	closeMaterializesIteratorState() === "[object Array Iterator],30,TypeError",
);
check("next is captured before the first step", capturedNext() === "1,2,3;0;100,200");

let passed = 0;
for (const [name, ok] of results) {
	if (ok) passed++;
	else console.log("FAIL: " + name);
}
console.log("RESULT " + passed + "/" + results.length);
