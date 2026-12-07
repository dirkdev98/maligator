"use strict";

const results = [];
function check(name, condition) {
	results.push([name, condition]);
}

function expectTypeError(operation) {
	try {
		operation();
		return false;
	} catch (error) {
		return error instanceof TypeError;
	}
}

check(
	"dense deque round trips",
	(() => {
		const values = Array.from({ length: 16 }, (_, index) => index);
		const rounds = 4096;
		let checksum = 0;
		for (let round = 0; round < rounds; round++) {
			values.push(round & 255, (round + 1) & 255);
			const popped = values.pop();
			const shifted = values.shift();
			const length = values.unshift((round * 3) & 255);
			const restored = values.pop();
			if (length !== 17 || values.length !== 16) return false;
			checksum += popped + shifted + restored + values[0];
		}
		console.log("dense-deque-operations", 4 * rounds);
		return checksum === 2088707 && values.length === 16;
	})(),
);

check(
	"empty pop and shift return undefined",
	(() => {
		const empty = [];
		for (let round = 0; round < 3; round++) {
			if (empty.pop() !== undefined || empty.shift() !== undefined) return false;
		}
		return empty.length === 0;
	})(),
);

check(
	"a shifted inline queue can prepend, drain, and refill",
	(() => {
		const queue = [0, 1, 2, 3];
		for (let index = 0; index < 3; index++) {
			if (queue.shift() !== index) return false;
		}
		if (queue.unshift(10, 20) !== 3 || queue.join() !== "10,20,3") return false;
		if (queue.shift() !== 10 || queue.shift() !== 20 || queue.shift() !== 3) return false;
		if (queue.length !== 0 || queue.shift() !== undefined) return false;
		return queue.push(40, 50) === 2 && queue.join() === "40,50";
	})(),
);

check(
	"a heap-backed queue retains every entry through interleaved growth and shifts",
	(() => {
		const size = 513;
		const queue = Array.from({ length: size }, (_, index) => ({ index }));
		const rounds = 2 * size;
		for (let index = 0; index < rounds; index++) {
			if (queue.shift()?.index !== index) return false;
			queue.push({ index: index + size });
		}
		if (queue.shift()?.index !== rounds || queue.length !== size - 1) return false;
		for (let index = 0; index < queue.length; index++) {
			if (queue[index]?.index !== rounds + index + 1) return false;
		}
		return true;
	})(),
);

check(
	"indexed access and array copies use the shifted contents",
	(() => {
		const values = ["discard", "first", "middle", "last"];
		if (values.shift() !== "discard" || values[0] !== "first") return false;
		values[0] = "updated";
		delete values[1];
		if (1 in values || values[1] !== undefined || values.length !== 3) return false;
		const sliced = values.slice();
		const concatenated = values.concat(["end"]);
		const spread = [...values];
		const iterated = [];
		for (const value of values) iterated.push(value);
		return (
			sliced.join() === "updated,,last" &&
			!(1 in sliced) &&
			concatenated.join() === "updated,,last,end" &&
			!(1 in concatenated) &&
			spread.join() === "updated,,last" &&
			1 in spread &&
			iterated.join() === "updated,,last" &&
			1 in iterated
		);
	})(),
);

check(
	"a sparse write preserves shifted own elements",
	(() => {
		const values = Array.from({ length: 513 }, (_, index) => index);
		values.shift();
		values[4096] = "sparse";
		return (
			values[0] === 1 &&
			values[511] === 512 &&
			!(512 in values) &&
			values[4096] === "sparse" &&
			values.length === 4097
		);
	})(),
);

check(
	"unshift with several arguments keeps their order",
	(() => {
		const values = [5];
		for (let round = 0; round < 2; round++) values.unshift(1, 2, 3, 4, 5, 6);
		return values.join(",") === "1,2,3,4,5,6,1,2,3,4,5,6,5";
	})(),
);

check(
	"holes read through the prototype chain",
	(() => {
		Array.prototype[0] = "inherited";
		const sparse = [, "b"];
		const shifted = sparse.shift();
		const tail = [, ,];
		const popped = tail.pop();
		delete Array.prototype[0];
		return shifted === "inherited" && sparse.length === 1 && popped === undefined;
	})(),
);

check(
	"frozen and fixed-length Arrays reject mutation",
	(() => {
		const frozen = [0, 1, 2];
		frozen.shift();
		Object.freeze(frozen);
		const fixed = [1, 2];
		Object.defineProperty(fixed, "length", { writable: false });
		return (
			expectTypeError(() => frozen.pop()) &&
			expectTypeError(() => frozen.shift()) &&
			expectTypeError(() => frozen.unshift(0)) &&
			expectTypeError(() => fixed.pop()) &&
			expectTypeError(() => fixed.shift()) &&
			expectTypeError(() => fixed.unshift(0)) &&
			frozen.length === 2 &&
			fixed.length === 2
		);
	})(),
);

check(
	"pop observes an own accessor and then an inherited getter on a hole",
	(() => {
		let reads = 0;
		class Stack extends Array {}
		Object.defineProperty(Stack.prototype, 0, {
			get() {
				reads++;
				return this.length;
			},
		});
		const stack = new Stack(2);
		Object.defineProperty(stack, 1, {
			configurable: true,
			get() {
				reads++;
				return this.length;
			},
		});
		return stack.pop() === 2 && stack.pop() === 1 && reads === 2 && stack.length === 0;
	})(),
);

check(
	"pop deletes exactly the properties allowed before a length write",
	(() => {
		const sealed = Object.seal([1]);
		const closed = Object.preventExtensions([2]);
		const fixed = [3];
		Object.defineProperty(fixed, "length", { writable: false });
		return (
			expectTypeError(() => sealed.pop()) &&
			sealed[0] === 1 &&
			closed.pop() === 2 &&
			closed.length === 0 &&
			expectTypeError(() => fixed.pop()) &&
			fixed.length === 1 &&
			!(0 in fixed)
		);
	})(),
);

check(
	"subclasses and own overrides keep their methods",
	(() => {
		class Tracked extends Array {
			pop() {
				return "tracked";
			}
		}
		const tracked = Tracked.from([1, 2]);
		const own = [1, 2];
		own.shift = () => "own";
		let matches = 0;
		for (let round = 0; round < 3; round++) {
			if (tracked.pop() === "tracked") matches++;
			if (own.shift() === "own") matches++;
		}
		return matches === 6 && tracked.length === 2 && own.length === 2;
	})(),
);

check(
	"array-likes use the generic algorithm",
	(() => {
		const like = { length: 2, 0: "a", 1: "b" };
		const popped = Array.prototype.pop.call(like);
		const shifted = Array.prototype.shift.call(like);
		const length = Array.prototype.unshift.call(like, "z");
		return popped === "b" && shifted === "a" && length === 1 && like[0] === "z";
	})(),
);

check(
	"pop keeps the loaded method when evaluating its argument replaces the prototype method",
	(() => {
		const previous = Array.prototype.pop;
		const values = [5, 9];
		try {
			const first = values.pop((Array.prototype.pop = () => "replaced"));
			return first === 9 && values.pop() === "replaced" && values.join() === "5";
		} finally {
			Array.prototype.pop = previous;
		}
	})(),
);

let passed = 0;
for (const [name, ok] of results) {
	if (ok) passed++;
	else console.log("FAIL: " + name);
}
console.log("RESULT " + passed + "/" + results.length);
