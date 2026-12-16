function count(source) {
	return [...source].length;
}

function countValues(source) {
	return [...source.values()].length;
}

function countEntries(source) {
	return [...source.entries()].length;
}

function duplicateValuesMap() {
	return new Map([
		["a", 7],
		["b", 7],
		["c", 9],
	]);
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
	"counts surviving Map values and entries without reading size"() {
		const map = duplicateValuesMap();
		map.delete("c");
		Object.defineProperty(map, "size", {
			get() {
				throw new Error("own size getter");
			},
		});
		return [countValues(map), countEntries(map)];
	},
	"calls a replacement Map values method"() {
		const map = duplicateValuesMap();
		let calls = 0;
		map.values = function* () {
			calls++;
			yield this.get("b");
		};
		return [countValues(map), calls];
	},
	"loads a replacement Map entries method once"() {
		const map = duplicateValuesMap();
		const effects = [];
		Object.defineProperty(map, "entries", {
			get() {
				effects.push("get");
				return function () {
					effects.push(this === map ? "call" : "wrong receiver");
					return [];
				};
			},
		});
		return [countEntries(map), effects];
	},
	"uses the Map iterator prototype next override"() {
		const map = duplicateValuesMap();
		const prototype = Object.getPrototypeOf(map.values());
		let calls = 0;
		prototype.next = function () {
			calls++;
			return { done: true };
		};
		return [countValues(map), countEntries(map), calls];
	},
	"uses a Map iterator @@iterator override"() {
		const map = duplicateValuesMap();
		const prototype = Object.getPrototypeOf(map.entries());
		let calls = 0;
		Object.defineProperty(prototype, Symbol.iterator, {
			value() {
				calls++;
				return [4].values();
			},
		});
		return [countValues(map), countEntries(map), calls];
	},
	"reads Array element accessors when counting values and entries"() {
		const effects = [];
		const input = [1, , 3];
		Object.defineProperty(input, 1, {
			get() {
				effects.push("read");
				return 2;
			},
		});
		return [countValues(input), countEntries(input), effects];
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
