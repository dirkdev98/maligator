"use strict";
// Records of counters that a loop updates and reads back inside a `try`, where code
// that may throw runs before and after the updates. Counts come from argv so Core
// cannot fold the loops.
const count = 2000 + process.argv.length;
const thrower = {
	valueOf() {
		throw new RangeError("scale");
	},
};

// `typeof` of a number names the counter, so the computed key is a constant.
function typedTotals(n, throwAt) {
	const totals = {
		number: 0,
		string: 0,
		boolean: 0,
		undefined: 0,
		object: 0,
		function: 0,
		bigint: 0,
		symbol: 0,
	};
	let sum = 0;
	let error = "none";
	for (let i = 0; i < n; i++) {
		try {
			const value = (i & 7) * (i === throwAt ? thrower : 3);
			const kind = typeof value;
			totals[kind] += kind === "string" ? value.length : 1;
			sum = (sum + totals[kind]) | 0;
		} catch (caught) {
			error = caught.name;
		}
	}
	return [sum, totals.number, totals.string, error];
}

const inputs = ["1", "2", "{", "4"];

// A parse that throws after the first update must leave that update in place.
function interruptedTallies(n) {
	const tally = { seen: 0, parsed: 0, total: 0 };
	let error = "none";
	for (let i = 0; i < n; i++) {
		try {
			tally.seen += 1;
			const parsed = JSON.parse(inputs[i & 3]);
			tally.parsed += 1;
			tally.total += parsed;
		} catch (caught) {
			error = caught.name;
		}
	}
	return [tally.seen, tally.parsed, tally.total, error];
}

// A throw right after an update hands the catch block the updated counter.
function rethrownTallies(n) {
	const tally = { seen: 0, failed: 0 };
	for (let i = 0; i < n; i++) {
		try {
			tally.seen += 1;
			if ((i & 3) === 0) {
				tally.failed += 1;
				throw i;
			}
		} catch {
			tally.seen += tally.failed;
		}
	}
	return [tally.seen, tally.failed];
}

console.log("typed", typedTotals(count, -1).join());
console.log("typed-thrown", typedTotals(count, count >> 1).join());
console.log("interrupted", interruptedTallies(count).join());
console.log("rethrown", rethrownTallies(count).join());
