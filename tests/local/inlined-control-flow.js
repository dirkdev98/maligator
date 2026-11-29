"use strict";

// Callees with loops, local to one function like a CommonJS module's and called from its
// other functions at more than one site, so the inliner copies them rather than moving them.
function main() {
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

	function indexOrThrow(values, wanted) {
		for (let index = 0; index < values.length; index++)
			if (values[index] === wanted) return index;
		throw new RangeError(`missing ${wanted}`);
	}

	function firstWord(text) {
		for (const word of text.split(" ")) if (word !== "") return word;
		return "";
	}

	function sumPassed(first, second, third) {
		let total = 0;
		for (let index = 0; index < arguments.length && index < 3; index++)
			total += index === 0 ? first : index === 1 ? second : third;
		return total;
	}

	function stackFromLoop(depth) {
		let error;
		for (let index = 0; index < depth; index++)
			if (index === depth - 1) error = new Error("deep");
		return error.stack.split("\n").some((line) => line.includes("stackFromLoop"));
	}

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

	function recursiveSum(values, index) {
		let sum = 0;
		for (let i = index; i < values.length && i < index + 2; i++) sum += values[i];
		return index >= values.length ? sum : sum + recursiveSum(values, index + 2);
	}

	function makeCounters(limit) {
		const counters = [];
		for (let index = 0; index < limit; index++) counters.push(() => index);
		return counters;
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

	function scan(texts) {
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

	const lines = [];
	const texts = ["a b c", "  lead", "none", "12ab", "x 99 y", ""];
	lines.push(scan(texts));
	lines.push(findAll([3, 1, 4, 1, 5], [4, 9, 5, 2]));
	lines.push(
		`words ${texts.map((text) => firstWord(text)).join(",")} ${firstWord("  late")}`,
	);
	lines.push(
		`passed ${sumPassed(1, 2, 3)} ${sumPassed()} ${sumPassed(4)} ${sumPassed(5, 6)}`,
	);
	lines.push(`stack ${stackFromLoop(3)} ${stackFromLoop(1)}`);
	lines.push(`handler ${loopWithHandler([1, "x", 2, null, 3])} ${loopWithHandler([])}`);
	lines.push(`recursive ${recursiveSum([1, 2, 3, 4, 5], 0)} ${recursiveSum([], 0)}`);
	const counters = makeCounters(3);
	lines.push(
		`counters ${counters.map((counter) => counter()).join(",")} ${makeCounters(1)[0]()}`,
	);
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
