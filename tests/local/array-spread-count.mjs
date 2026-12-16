function count(source) {
	return [...source].length;
}

const scenarios = {
	"counts packed array elements"() {
		return count([1, 2, 3]);
	},
	"reads inherited elements in holes"() {
		const effects = [];
		Object.defineProperty(Array.prototype, 1, {
			configurable: true,
			get() {
				effects.push("inherited");
				return 2;
			},
		});
		try {
			return [count([1, , 3]), effects];
		} finally {
			delete Array.prototype[1];
		}
	},
	"uses the source iterator override"() {
		const input = [1, 2, 3];
		input[Symbol.iterator] = function* () {
			yield 4;
		};
		return count(input);
	},
	"uses the array iterator prototype next override"() {
		const prototype = Object.getPrototypeOf([][Symbol.iterator]());
		const original = prototype.next;
		prototype.next = function () {
			return { done: true };
		};
		try {
			return count([1, 2, 3]);
		} finally {
			prototype.next = original;
		}
	},
	"propagates an abrupt iterator value read"() {
		const effects = [];
		const input = {
			[Symbol.iterator]() {
				return {
					next() {
						return {
							get value() {
								effects.push("value");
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
};
const scenario = process.env.SPREAD_COUNT_CASE;
if (scenario === "list") console.log(Object.keys(scenarios).join("\n"));
else console.log(JSON.stringify(scenarios[scenario]()));
