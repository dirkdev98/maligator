"use strict";

// Callees with loops, each created in the function that calls it and called there at more
// than one site, so the inliner copies them, loops included, rather than moving them.
function main() {
	function scan(texts) {
		function countSpaces(text) {
			let count = 0;
			for (let index = 0; index < text.length; index++)
				if (text.charCodeAt(index) === 32) count++;
			return count;
		}

		function skipDigits(text, index) {
			while (index < text.length) {
				const code = text.charCodeAt(index);
				if (code < 48 || code > 57) break;
				index++;
			}
			return index;
		}

		let spaces = 0;
		let digits = 0;
		for (let round = 0; round < 200; round++) {
			for (const text of texts) {
				spaces += countSpaces(text);
				digits += skipDigits(text, 0) + skipDigits(text, 2);
			}
		}
		return `spaces ${spaces} digits ${digits} ${countSpaces("a  b")}`;
	}

	function findAll(values, wanted) {
		function indexOrThrow(values, wanted) {
			for (let index = 0; index < values.length; index++)
				if (values[index] === wanted) return index;
			throw new RangeError(`missing ${wanted}`);
		}

		const found = [];
		for (const value of wanted) {
			try {
				found.push(indexOrThrow(values, value));
			} catch (error) {
				found.push(`${error.name}: ${error.message}`);
			}
		}
		let uncaught = "none";
		try {
			for (let round = 0; round < 3; round++) indexOrThrow(values, round + 4);
		} catch (error) {
			uncaught = `${error instanceof RangeError} ${error.message}`;
		}
		return `found ${found.join(", ")} across ${uncaught}`;
	}

	function words(texts) {
		function firstWord(text) {
			for (const word of text.split(" ")) if (word !== "") return word;
			return "";
		}

		const first = [];
		for (const text of texts) first.push(firstWord(text));
		return `words ${first.join(",")} ${firstWord("  late")}`;
	}

	function passed() {
		function sumPassed(first, second, third) {
			let total = 0;
			for (let index = 0; index < arguments.length && index < 3; index++)
				total += index === 0 ? first : index === 1 ? second : third;
			return total;
		}

		return `passed ${sumPassed(1, 2, 3)} ${sumPassed()} ${sumPassed(4)} ${sumPassed(5, 6)}`;
	}

	function stacks() {
		function stackFromLoop(depth) {
			let error;
			for (let index = 0; index < depth; index++)
				if (index === depth - 1) error = new Error("deep");
			return error.stack.split("\n").some((line) => line.includes("stackFromLoop"));
		}

		return `stack ${stackFromLoop(3)} ${stackFromLoop(1)}`;
	}

	function handlers() {
		function loopWithHandler(values) {
			let sum = 0;
			for (const value of values) {
				try {
					if (typeof value !== "number") throw new TypeError(String(value));
					sum += value;
				} catch {
					sum -= 1;
				}
			}
			return sum;
		}

		return `handler ${loopWithHandler([1, "x", 2, null, 3])} ${loopWithHandler([])}`;
	}

	function recursion() {
		function recursiveSum(values, index) {
			let sum = 0;
			for (let i = index; i < values.length && i < index + 2; i++) sum += values[i];
			return index >= values.length ? sum : sum + recursiveSum(values, index + 2);
		}

		return `recursive ${recursiveSum([1, 2, 3, 4, 5], 0)} ${recursiveSum([], 0)}`;
	}

	function counters() {
		function makeCounters(limit) {
			const made = [];
			for (let index = 0; index < limit; index++) made.push(() => index);
			return made;
		}

		return `counters ${makeCounters(3)
			.map((counter) => counter())
			.join(",")} ${makeCounters(1)[0]()}`;
	}

	async function asyncLoop(values) {
		let sum = 0;
		for (const value of values) {
			try {
				sum += await value;
			} catch {
				sum += 100;
			}
		}
		return sum;
	}

	const finallyLog = [];
	function* generatorLoop(limit) {
		for (let index = 0; index < limit; index++) {
			try {
				yield index;
			} finally {
				finallyLog.push(`g${index}`);
			}
		}
	}

	const lines = [];
	const texts = ["a b c", "  lead", "none", "12ab", "x 99 y", ""];
	lines.push(scan(texts));
	lines.push(findAll([3, 1, 4, 1, 5], [4, 9, 5, 2]));
	lines.push(words(texts));
	lines.push(passed());
	lines.push(stacks());
	lines.push(handlers());
	lines.push(recursion());
	lines.push(counters());
	let generated = 0;
	for (const value of generatorLoop(3)) generated += value;
	for (const value of generatorLoop(2)) {
		generated += value;
		break;
	}
	lines.push(`generator ${generated} ${finallyLog.join(",")}`);
	asyncLoop([1, Promise.resolve(2), Promise.reject(new Error("no"))]).then((sum) => {
		lines.push(`async ${sum}`);
		console.log(lines.join("\n"));
	});
}

main();

function throughMethod(limit) {
	let value = 0;
	function advance() {
		do {
			if (++value > limit) throw value;
		} while (value < 3);
		return value;
	}
	const counter = {
		read() {
			return advance();
		},
	};
	let trace = "";
	for (let i = 0; i < 4; i++) {
		try {
			trace += counter.read();
		} catch (error) {
			trace += ":" + error;
		}
	}
	return trace;
}
console.log(throughMethod(1), throughMethod(4));

const literalKeys = [];
for (const key in { first: literalKeys.push("initializer") }) {
	literalKeys.push(() => key);
	continue;
}
for (const key in {
	get second() {
		throw new Error("enumeration read the property");
	},
}) {
	literalKeys.push(key);
}
for (const key in { __proto__: { inherited: true } }) literalKeys.push(key);
try {
	for (const key in { fails: key }) literalKeys.push("unreachable");
} catch (error) {
	literalKeys.push(error.name);
}
console.log(
	literalKeys.map((key) => (typeof key === "function" ? key() : key)).join(","),
);
