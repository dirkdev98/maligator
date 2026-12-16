function count(source, effects) {
	return source.filter((value, index, input) => {
		effects.push(value);
		if (value === 1) input.push(5);
		if (value === 9) throw new RangeError();
		return value & 1;
	}).length;
}

function repeatedCount(source, effects) {
	const result = source.filter((value) => {
		effects.push(value);
		if (value === 9) throw new RangeError();
		return value;
	});
	return result.length ? result.length : 0;
}

const scenarios = {
	"counts matches within the initial length"() {
		const effects = [];
		return [count([1, 2, 3], effects), effects];
	},
	"visits inherited indices and skips absent indices"() {
		const effects = [];
		const input = [1, , , 4];
		Object.defineProperty(Array.prototype, 2, {
			configurable: true,
			value: 3,
			writable: true,
		});
		try {
			return [count(input, effects), effects];
		} finally {
			delete Array.prototype[2];
		}
	},
	"reads the custom species result length"() {
		const effects = [];
		const input = [1, 2, 3];
		input.constructor = {
			get [Symbol.species]() {
				effects.push("species");
				return function Result() {
					return {
						get length() {
							return this[0] + this[1] + 10;
						},
					};
				};
			},
		};
		return [count(input, effects), effects];
	},
	"propagates callback exceptions"() {
		const effects = [];
		try {
			return count([1, 9, 3], effects);
		} catch (error) {
			return [error.name, effects];
		}
	},
	"counts matches on the taken branch"() {
		const effects = [];
		return [repeatedCount([0, 1, 2], effects), repeatedCount([0], effects), effects];
	},
	"reads the changing species length at both original sites"() {
		const effects = [];
		const input = [1, 2];
		Object.defineProperty(input, "constructor", {
			value: {
				[Symbol.species]: function Result() {
					effects.push("species");
					let reads = 0;
					return {
						get length() {
							effects.push("length");
							return ++reads === 1 ? 1 : 42;
						},
					};
				},
			},
		});
		return [repeatedCount(input, effects), effects];
	},
	"propagates a late exception before either length read"() {
		const effects = [];
		try {
			return repeatedCount([1, 9, 3], effects);
		} catch (error) {
			return [error.name, effects];
		}
	},
};
const scenario = process.env.FILTER_COUNT_CASE;
if (scenario === "list") console.log(Object.keys(scenarios).join("\n"));
else console.log(JSON.stringify(scenarios[scenario]()));
