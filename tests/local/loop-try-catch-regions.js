"use strict";
const results = [];
function show(value) {
	if (Array.isArray(value)) return `[${value.map(show).join(",")}]`;
	return Object.is(value, -0) ? "-0" : `${typeof value}:${String(value)}`;
}
function record(label, value) {
	results.push(`${label}=${show(value)}`);
}

function scenario() {
	const base = { inherited: 5 };
	const item = Object.assign(Object.create(base), { a: 1, b: 2, value: 3, c: 4 });
	function readFields() {
		return item.value + item.c + item.inherited + item.a;
	}
	function read() {
		return readFields();
	}
	// The differential fuzzer's timing loop: `result` stays undefined until an
	// iteration assigns it.
	function sample(count) {
		let result, error;
		for (let i = 0; i < count; i++) {
			try {
				result = read();
			} catch (e) {
				error = e.name;
			}
		}
		return [result, error];
	}
	function sum(count) {
		let total = 0;
		for (let i = 0; i < count; i++) {
			try {
				total += read();
			} catch (e) {}
		}
		return total;
	}
	function keep(count) {
		let result = "initial";
		for (let i = 0; i < count; i++) {
			try {
				result = read() * i;
			} catch (e) {}
		}
		return result;
	}
	function alternate(count) {
		let result;
		for (let i = 0; i < count; i++) {
			try {
				if (i % 2 === 1) result = read() + i;
			} catch (e) {}
		}
		return result;
	}
	function every(count, period) {
		let result, error;
		let failures = 0;
		for (let i = 0; i < count; i++) {
			try {
				if (i % period === period - 1) throw new RangeError(`skip ${i}`);
				result = read() + i;
			} catch (e) {
				error = e.message;
				failures++;
			}
		}
		return [result, error, failures];
	}
	function late(count, limit) {
		let result, error;
		let failures = 0;
		for (let i = 0; i < count; i++) {
			try {
				if (i >= limit) throw new Error(`late ${i}`);
				result = read() * 2;
			} catch (e) {
				error = e.message;
				failures++;
			}
		}
		return [result, error, failures];
	}
	function weightAfterFailure(count) {
		let total = 0;
		let weight = 1;
		for (let i = 0; i < count; i++) {
			try {
				if (i === 3) throw 0;
				total += weight * read();
			} catch {
				weight = 2;
			}
		}
		return total;
	}
	function mutateInCatch(count) {
		const own = Object.assign(Object.create(base), { a: 1, b: 2, value: 3, c: 4 });
		let total = 0;
		for (let i = 0; i < count; i++) {
			try {
				if (i % 7 === 6) throw new Error("mutate");
				total += own.value + own.inherited;
			} catch (e) {
				own.value += 10;
			}
		}
		return total;
	}
	function finals(count) {
		let total = 0;
		let done = 0;
		for (let i = 0; i < count; i++) {
			try {
				total += read();
			} finally {
				done++;
			}
		}
		return [total, done];
	}
	function breakOut(count, stop) {
		let total = 0;
		let done = 0;
		for (let i = 0; i < count; i++) {
			try {
				if (i === stop) break;
				total += read();
			} catch (e) {
				total = -1;
			} finally {
				done++;
			}
		}
		return [total, done];
	}
	function skip(count) {
		let total = 0;
		for (let i = 0; i < count; i++) {
			try {
				if (i % 3 === 0) continue;
				total += read();
			} catch (e) {}
		}
		return total;
	}
	function returnFrom(count, stop) {
		let total = 0;
		for (let i = 0; i < count; i++) {
			try {
				if (i === stop) return total;
				total += read();
			} catch (e) {}
		}
		return -1;
	}
	function rethrow(count, limit) {
		let total = 0;
		try {
			for (let i = 0; i < count; i++) {
				try {
					if (i === limit) throw new Error(`at ${i}`);
					total += read();
				} catch (e) {
					if (i > 0) throw e;
				}
			}
		} catch (e) {
			return [total, e.message];
		}
		return [total, "none"];
	}
	function captured(count) {
		const handlers = [];
		let total = 0;
		for (let i = 0; i < count; i++) {
			try {
				if (i % 4 === 1) throw new Error(`e${i}`);
				total += read();
			} catch (e) {
				handlers.push(() => `${e.message}:${i}`);
			}
		}
		return [total, handlers.map((handler) => handler()).join(" ")];
	}
	function nestedCatch(count) {
		let total = 0;
		let error;
		for (let i = 0; i < count; i++) {
			try {
				if (i === 2) throw new TypeError("outer");
				total += read();
			} catch (e) {
				try {
					JSON.parse("{");
				} catch (inner) {
					error = `${e.name}/${inner.name}`;
				}
			}
		}
		return [total, error];
	}
	function whileContinue(count) {
		let total = 0;
		let i = 0;
		while (i < count) {
			i++;
			try {
				if (i % 5 === 0) throw 1;
				total += read();
			} catch {
				continue;
			}
			total += 1;
		}
		return total;
	}
	function labeled(rows, columns) {
		let total = 0;
		outer: for (let row = 0; row < rows; row++) {
			for (let column = 0; column < columns; column++) {
				try {
					if (column === row) continue outer;
					total += read() * column;
				} catch (e) {}
			}
		}
		return total;
	}
	function* generate(count) {
		let total = 0;
		for (let i = 0; i < count; i++) {
			try {
				total += read();
				yield total;
			} catch (e) {
				yield -1;
			}
		}
		return total;
	}
	async function awaiting(count) {
		let total = 0;
		for (let i = 0; i < count; i++) {
			try {
				if (i === 2) await Promise.reject(new Error("rejected"));
				total += await Promise.resolve(read());
			} catch (e) {
				total += 100;
			}
		}
		return total;
	}
	function fields() {
		return [item.value, item.c, item.inherited, item.a];
	}
	return {
		item,
		sample,
		sum,
		keep,
		alternate,
		every,
		late,
		weightAfterFailure,
		mutateInCatch,
		finals,
		breakOut,
		skip,
		returnFrom,
		rethrow,
		captured,
		nestedCatch,
		whileContinue,
		labeled,
		generate,
		awaiting,
		fields,
	};
}

// Elements the loop multiplies, one of which throws from its conversion, so the
// region restarts that iteration in the original loop, whose catch block runs.
function convert(values) {
	let last;
	let error;
	let failures = 0;
	let total = 0;
	for (let i = 0; i < values.length; i++) {
		try {
			last = values[i] * 2;
			total += last;
		} catch (e) {
			error = e.message;
			failures++;
		}
	}
	return [total, last, error, failures];
}
// A loop inside the try: the catch reads what the iteration before the throw wrote.
function lastBeforeThrow(values) {
	let last = -1;
	let total = 0;
	try {
		for (let i = 0; i < values.length; i++) {
			last = values[i] * 2;
			total += last;
		}
		return [total, last];
	} catch (e) {
		return [e.message, last];
	}
}

const loops = 300;
// Few warm rounds keep the GC stress run short; the regions mode measures admissions.
const rounds = 10;
if (process.argv[2] === "regions") {
	const fast = scenario();
	let checksum = 0;
	for (let round = 0; round < loops; round++) {
		checksum += fast.sample(200)[0];
		checksum += fast.sum(200);
		checksum += fast.keep(200);
	}
	console.log(`checksum=${checksum}`);
	console.log(`loops=${3 * loops}`);
} else {
	const fast = scenario();
	for (let round = 0; round < rounds; round++) {
		fast.sample(50);
		fast.sum(50);
		fast.keep(50);
		fast.alternate(50);
		fast.every(50, 7);
		fast.late(50, 40);
	}
	for (const count of [0, 1, 2, 7, 1000]) {
		record(`sample ${count}`, fast.sample(count));
		record(`sum ${count}`, fast.sum(count));
		record(`keep ${count}`, fast.keep(count));
		record(`alternate ${count}`, fast.alternate(count));
	}
	record("every", fast.every(1000, 7));
	record("every always", fast.every(20, 1));
	record("late", fast.late(1000, 600));
	record("late never", fast.late(100, 1000));
	record("weight", fast.weightAfterFailure(100));
	record("mutate", fast.mutateInCatch(100));
	record("finals", fast.finals(100));
	record("break", fast.breakOut(100, 37));
	record("skip", fast.skip(100));
	record("return", fast.returnFrom(100, 41));
	record("rethrow first", fast.rethrow(100, 0));
	record("rethrow later", fast.rethrow(100, 55));
	record("captured", fast.captured(12));
	record("nested", fast.nestedCatch(10));
	record("while", fast.whileContinue(100));
	record("labeled", fast.labeled(8, 8));
	record("generator", [...fast.generate(6)]);
	record("fields", fast.fields());

	// The getter makes every read throw from now on.
	const throwing = scenario();
	for (let round = 0; round < rounds; round++) throwing.sample(50);
	Object.defineProperty(throwing.item, "value", {
		get() {
			throw new TypeError("value");
		},
	});
	record("throwing sample", throwing.sample(100));
	record("throwing sum", throwing.sum(100));
	record("throwing keep", throwing.keep(100));
	record("throwing every", throwing.every(100, 7));

	// The getter throws on every fifth read only.
	const flaky = scenario();
	for (let round = 0; round < rounds; round++) flaky.sample(50);
	let reads = 0;
	Object.defineProperty(flaky.item, "c", {
		get() {
			reads++;
			if (reads % 5 === 0) throw new RangeError(`read ${reads}`);
			return 4 + (reads % 3);
		},
	});
	record("flaky sample", flaky.sample(100));
	record("flaky sum", flaky.sum(100));
	record("flaky late", flaky.late(100, 80));
	record("flaky reads", reads);

	// A changed field keeps every iteration on the fast path with the new value.
	const changed = scenario();
	for (let round = 0; round < rounds; round++) changed.sample(50);
	changed.item.value = 1.5;
	record("changed sample", changed.sample(100));
	record("changed sum", changed.sum(100));
	changed.item.value = "text";
	record("text sample", changed.sample(100));
	record("text sum", changed.sum(100));

	const numbers = [];
	for (let i = 0; i < 1000; i++) numbers.push(i & 31);
	for (let round = 0; round < rounds; round++) {
		convert(numbers);
		lastBeforeThrow(numbers);
	}
	const poisoned = numbers.slice();
	for (const index of [100, 400, 401, 999])
		poisoned[index] = {
			valueOf() {
				throw new Error(`poisoned ${index}`);
			},
		};
	record("convert", convert(numbers));
	record("convert poisoned", convert(poisoned));
	record("last", lastBeforeThrow(numbers));
	record("last poisoned", lastBeforeThrow(poisoned));

	fast.awaiting(5).then((total) => {
		record("async", total);
		console.log(results.join("\n"));
	});
}
