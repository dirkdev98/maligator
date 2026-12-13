const events = [];
const scenario = process.env.ITERATOR_NEXT_CASE ?? "semantics";

function wrap(iterator) {
	return {
		[Symbol.iterator]() {
			return iterator;
		},
	};
}

function consume(source, limit) {
	const values = [];
	for (const value of source) {
		values.push(value);
		if (values.length === limit) break;
	}
	return values;
}

function counter(label, count) {
	let index = 0;
	const iterator = {
		next: function () {
			events.push(label, this === iterator, typeof this, arguments.length);
			return index < count ? { value: label + index++, done: false } : { done: true };
		},
		return: function () {
			events.push(`${label} return`, this === iterator, arguments.length);
			return {};
		},
	};
	return iterator;
}

function quiet(count) {
	let index = 0;
	return {
		next() {
			return index < count ? { value: index++, done: false } : { done: true };
		},
	};
}

if (scenario === "semantics") {
	function* generate() {
		yield "g0";
		yield "g1";
	}
	const sources = [
		() => wrap(counter("a", 2)),
		() => ["x", "y"],
		() => wrap(counter("b", 3)),
		() => generate(),
		() => new Map([["k", 1]]).keys(),
		() => wrap({ next: 1 }),
		() => wrap({ next: class {} }),
		() =>
			wrap({
				next() {
					return 1;
				},
			}),
		() => wrap(counter("a", 1)),
	];
	for (let round = 0; round < 3; round++) {
		for (const make of sources) {
			try {
				events.push(consume(make(), 10));
			} catch (error) {
				events.push(error.constructor.name);
			}
		}
	}

	events.push(consume(wrap(counter("c", 5)), 2));

	let replacedIndex = 0;
	const replaced = {
		next: function () {
			replaced.next = function () {
				throw new Error("replaced next was called");
			};
			return replacedIndex < 3 ? { value: replacedIndex++, done: false } : { done: true };
		},
	};
	events.push(consume(wrap(replaced), 10));

	let failingIndex = 0;
	const failing = {
		next: function () {
			if (failingIndex === 2) throw new RangeError("fictional next failure");
			return { value: failingIndex++, done: false };
		},
		return: function () {
			events.push("closed after a throwing next");
			return {};
		},
	};
	try {
		consume(wrap(failing), 10);
	} catch (error) {
		events.push(error.constructor.name, error.message);
	}

	const kept = [];
	for (const value of wrap(quiet(300))) {
		const garbage = Array.from({ length: 8 }, (_, index) => ({ index, value }));
		kept.push(garbage[value % 8].value);
	}
	events.push(kept.reduce((sum, value) => sum + value, 0));
	console.log(JSON.stringify(events));
} else if (scenario === "steps") {
	const length = Number(process.env.ITERATOR_NEXT_LENGTH);
	let total = 0;
	for (let round = 0; round < 100; round++)
		for (const value of wrap(quiet(length))) total += value;
	console.log(total);
}
