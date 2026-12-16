function count(source) {
	return [...source.keys()].length;
}

const scenarios = {
	"counts holes and leaves indexed getters unread"() {
		const input = [1, , 3];
		Object.defineProperty(input, 0, {
			get() {
				throw new RangeError();
			},
		});
		return count(input);
	},
	"calls an overridden keys method"() {
		const input = [1, 2, 3];
		input.keys = () => [8, 9];
		return count(input);
	},
	"calls the iterator next override"() {
		const prototype = Object.getPrototypeOf([].keys());
		const original = prototype.next;
		prototype.next = () => ({ done: true });
		try {
			return count([1, 2, 3]);
		} finally {
			prototype.next = original;
		}
	},
	"calls the iterator symbol override"() {
		const prototype = Object.getPrototypeOf([].keys());
		Object.defineProperty(prototype, Symbol.iterator, {
			configurable: true,
			value: function () {
				return [5][Symbol.iterator]();
			},
		});
		try {
			return count([1, 2, 3]);
		} finally {
			delete prototype[Symbol.iterator];
		}
	},
};
const scenario = process.env.KEYS_PROJECTION_CASE;
if (scenario === "list") console.log(Object.keys(scenarios).join("\n"));
else console.log(JSON.stringify(scenarios[scenario]()));
