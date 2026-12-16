function count(source) {
	const [first, ...tail] = source;
	return [first, tail.length];
}

function countWithDefault(source, initialize) {
	const [first = initialize(), ...tail] = source;
	return [first, tail.length];
}

const scenarios = {
	"counts the packed suffix"() {
		return count([1, 2, 3]);
	},
	"reads every iterator value while counting"() {
		const effects = [];
		const input = {
			[Symbol.iterator]() {
				let index = 0;
				return {
					next() {
						if (index === 3) return { done: true };
						const current = index++;
						return {
							get value() {
								effects.push(current);
								return current;
							},
						};
					},
				};
			},
		};
		return [count(input), effects];
	},
	"propagates a rest value getter exception"() {
		const effects = [];
		const input = {
			[Symbol.iterator]() {
				let index = 0;
				return {
					next() {
						if (index++ === 0) return { value: 1 };
						return {
							get value() {
								throw new RangeError();
							},
						};
					},
					return() {
						effects.push("return");
						return {};
					},
				};
			},
		};
		try {
			return count(input);
		} catch (error) {
			return [error.name, effects];
		}
	},
	"closes the iterator if an earlier default throws"() {
		const effects = [];
		const input = {
			[Symbol.iterator]() {
				return {
					next() {
						return { value: undefined };
					},
					return() {
						effects.push("return");
						return {};
					},
				};
			},
		};
		try {
			return countWithDefault(input, () => {
				throw new RangeError();
			});
		} catch (error) {
			return [error.name, effects];
		}
	},
};
const scenario = process.env.REST_PROJECTION_CASE;
if (scenario === "list") console.log(Object.keys(scenarios).join("\n"));
else console.log(JSON.stringify(scenarios[scenario]()));
