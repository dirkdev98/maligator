function last(source) {
	return source.slice(-1)[0];
}

const scenarios = {
	"returns the last own element"() {
		return last([1, 2, 3]);
	},
	"reads an inherited index from the empty result"() {
		Object.defineProperty(Array.prototype, 0, {
			configurable: true,
			value: 7,
			writable: true,
		});
		try {
			return last([]);
		} finally {
			delete Array.prototype[0];
		}
	},
	"reads a source index inherited through a hole"() {
		const input = [1, ,];
		Object.defineProperty(Array.prototype, 1, {
			configurable: true,
			value: 8,
			writable: true,
		});
		try {
			return last(input);
		} finally {
			delete Array.prototype[1];
		}
	},
	"reads the custom species result index"() {
		const input = [1, 2, 3];
		const target = new Proxy(
			{},
			{
				get(object, key) {
					return key === "0" ? 9 : object[key];
				},
			},
		);
		input.constructor = {
			[Symbol.species]: function Result() {
				return target;
			},
		};
		return last(input);
	},
};
const scenario = process.env.SLICE_PROJECTION_CASE;
if (scenario === "list") console.log(Object.keys(scenarios).join("\n"));
else console.log(JSON.stringify(scenarios[scenario]()));
