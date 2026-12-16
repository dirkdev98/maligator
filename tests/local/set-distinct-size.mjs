function size(source) {
	return new Set(source).size;
}

const scenarios = {
	"NaN and signed zero"() {
		return size([NaN, NaN, 0, -0]);
	},
	"equal string content"() {
		return size(["cat", ["c", "a", "t"].join("")]);
	},
	"symbol identity"() {
		const symbol = Symbol("cat");
		return size([symbol, symbol, Symbol("cat")]);
	},
	"BigInt value and Number type"() {
		return size([1, 1n, BigInt("1"), 2n]);
	},
	"arrays above the local bound"() {
		return size(Array.from({ length: 19 }, (_, i) => i));
	},
	"hole contributes undefined"() {
		return size([, 0]);
	},
	"inherited getter at a hole"() {
		const array = [, undefined, 0];
		Object.setPrototypeOf(
			array,
			Object.create(Array.prototype, {
				0: {
					get() {
						return 7;
					},
				},
			}),
		);
		return size(array);
	},
	"object identity"() {
		const object = {};
		return size([object, object, {}]);
	},
	"patched Set adder"() {
		Set.prototype.add = function () {
			return this;
		};
		return size([1, 2]);
	},
	"patched Set size getter"() {
		Object.defineProperty(Set.prototype, "size", {
			get() {
				return 7;
			},
		});
		return size([1, 2]);
	},
	"patched Array iteration"() {
		Array.prototype[Symbol.iterator] = function* () {
			yield 11;
		};
		return size([1, 2]);
	},
	"patched Array iterator next"() {
		Object.getPrototypeOf([].values()).next = () => ({ done: true });
		return size([1, 2]);
	},
	"replaced Set constructor"() {
		globalThis.Set = class {
			size = 7;
		};
		return size([1, 2]);
	},
};

const scenario = process.env.SET_DISTINCT_SIZE_CASE;
if (scenario === "list") console.log(Object.keys(scenarios).join("\n"));
else console.log(JSON.stringify(scenarios[scenario]()));
