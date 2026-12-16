function size(source) {
	return new Map(source).size;
}

const map = new Map([
	[1, 0],
	[2, 0],
]);
const scenarios = {
	"live entries after deletion"() {
		map.delete(1);
		return size(map);
	},
	"custom iterable entries"() {
		return size({
			*[Symbol.iterator]() {
				yield [0, 0];
			},
		});
	},
	"Map subclass iterator"() {
		class Derived extends Map {
			*[Symbol.iterator]() {
				yield [0, 0];
			}
		}
		return size(new Derived(map));
	},
	"replaced global with Map subclass"() {
		globalThis.Map = class extends Map {
			get size() {
				return 7;
			}
		};
		return size(map);
	},
	"source own iterator"() {
		map[Symbol.iterator] = function* () {
			yield [0, 0];
		};
		return size(map);
	},
	"patched Map prototype iterator"() {
		Map.prototype[Symbol.iterator] = function* () {
			yield [0, 0];
		};
		return size(map);
	},
	"patched Map iterator next"() {
		Object.getPrototypeOf(map.entries()).next = () => ({ done: true });
		return size(map);
	},
	"patched adder"() {
		Map.prototype.set = function () {
			return this;
		};
		return size(map);
	},
	"patched size getter"() {
		Object.defineProperty(Map.prototype, "size", {
			get() {
				return 7;
			},
		});
		return size(map);
	},
	"throwing iterator getter"() {
		let message;
		Object.defineProperty(map, Symbol.iterator, {
			get() {
				throw new Error("iterator");
			},
		});
		try {
			size(map);
		} catch (error) {
			message = error.message;
		}
		return message;
	},
};

const scenario = process.env.MAP_COPY_SIZE_CASE;
if (scenario === "list") console.log(Object.keys(scenarios).join("\n"));
else console.log(JSON.stringify(scenarios[scenario]()));
