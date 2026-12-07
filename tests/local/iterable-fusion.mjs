"use strict";
const results = {};

function scenario(limit, stopAt) {
	let calls = 0,
		requests = 0;
	let input = {
		[Symbol.iterator]() {
			let i = 0;
			return {
				next() {
					requests++;
					return i < limit ? { value: ++i, done: false } : { done: true };
				},
				return() {
					calls++;
					return { done: true };
				},
			};
		},
	};
	function visit() {
		let sum = 0;
		for (const n of input) {
			sum += n;
			if (n === stopAt) break;
		}
		return sum;
	}
	const sums = [visit(), visit(), visit()];
	return { sums, requests, calls };
}
results.traversal = [scenario(3, -1), scenario(4, 2), scenario(0, 1), scenario(2, 1)];

function throwingReturn() {
	let closed = 0;
	const flags = [{}, {}, undefined, {}, {}, {}, {}];
	let range = {
		[Symbol.iterator]() {
			let at = 0;
			return {
				next() {
					at++;
					return { value: at, done: at > 5 };
				},
				return() {
					closed++;
					// Reading through the missing flag at 2 throws a TypeError.
					return { done: flags[at].done };
				},
			};
		},
	};
	function consume(stop, fail) {
		let total = 0;
		try {
			for (const value of range) {
				total += value;
				if (value === fail) throw new Error("body " + value);
				if (value === stop) break;
			}
		} catch (error) {
			return total + ":" + (error instanceof TypeError ? error.name : error.message);
		}
		return String(total);
	}
	return [
		consume(3, -1),
		consume(-1, 2),
		consume(2, -1),
		consume(-1, 4),
		consume(-1, -1),
		closed,
	];
}
results.closing = throwingReturn();

function throwingNext() {
	const table = [{ word: "w0" }, { word: "w1" }];
	let returns = 0;
	let words = {
		[Symbol.iterator]() {
			let index = 0;
			return {
				next() {
					// The entry past the table is undefined, so its read throws a TypeError.
					const entry = table[index++];
					return { value: entry.word, done: false };
				},
				return() {
					returns++;
					return {};
				},
			};
		},
	};
	function join() {
		let text = "";
		try {
			for (const word of words) text += word;
		} catch (error) {
			return text + "|" + error.name;
		}
		return text;
	}
	return [join(), join(), returns];
}
results.nextExceptions = throwingNext();

function sharedState() {
	let offset = 10;
	let source = {
		[Symbol.iterator]() {
			let step = 0;
			let last;
			return {
				next() {
					step++;
					last = offset + step;
					return { value: last, done: step > 3 };
				},
				return() {
					offset += last;
					return { done: true };
				},
			};
		},
	};
	function collect(stop) {
		const seen = [];
		for (const value of source) {
			seen.push(value);
			offset++;
			if (seen.length === stop) break;
		}
		return seen.join(",");
	}
	return [collect(2), collect(-1), collect(1), offset];
}
results.sharedState = sharedState();

function firstValues() {
	let limit,
		requests = 0,
		closed = 0;
	const source = {
		[Symbol.iterator]() {
			let step = 0;
			return {
				next() {
					requests++;
					return { value: ++step, done: step > limit };
				},
				return() {
					closed += step;
					return {};
				},
			};
		},
	};
	function first(bound) {
		limit = bound;
		const [value] = source;
		return value;
	}
	const bound = Number(process.argv[2] ?? "1");
	const values = [first(0) === undefined, first(bound)];
	return { values, requests, closed };
}
results.destructuring = firstValues();
console.log(JSON.stringify(results));
