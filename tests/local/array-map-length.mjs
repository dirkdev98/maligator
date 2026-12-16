function length(source, effects) {
	return source.map((value, index, input) => {
		effects.push(index);
		if (index === 0) input.push(5);
		return value + 1;
	}).length;
}

const scenarios = {
	"returns the initial length and skips holes"() {
		const effects = [];
		return [length([1, , 3], effects), effects];
	},
	"reads the custom species result length"() {
		const effects = [];
		const input = [1, 2, 3];
		input.constructor = {
			[Symbol.species]: function Result(length) {
				effects.push(length);
				return {
					get length() {
						return this[0] + this[2] + 10;
					},
				};
			},
		};
		return [length(input, effects), effects];
	},
	"propagates a conversion thrown by the callback"() {
		const effects = [];
		const value = {
			valueOf() {
				effects.push("valueOf");
				throw new RangeError();
			},
		};
		try {
			return length([1, value, 3], effects);
		} catch (error) {
			return [error.name, effects];
		}
	},
};
const scenario = process.env.MAP_LENGTH_CASE;
if (scenario === "list") console.log(Object.keys(scenarios).join("\n"));
else console.log(JSON.stringify(scenarios[scenario]()));
