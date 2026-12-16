function count(map) {
	return [...map.keys()].length;
}

const map = new Map([
	[1, 0],
	[2, 0],
]);
const mapIteratorPrototype = Object.getPrototypeOf(map.keys());

const scenarios = {
	"internal entry count"() {
		Object.defineProperty(map, "size", {
			get() {
				throw new Error("own size getter");
			},
		});
		map.delete(1);
		return count(map);
	},
	"Map subclass keys"() {
		class Derived extends Map {
			*keys() {
				yield 11;
			}
		}
		return count(new Derived(map));
	},
	"patched keys lookup"() {
		Map.prototype.keys = function* () {
			yield 11;
		};
		return count(map);
	},
	"patched Map iterator next"() {
		mapIteratorPrototype.next = () => ({ done: true });
		return count(map);
	},
	"patched iterator identity method"() {
		Object.getPrototypeOf(mapIteratorPrototype)[Symbol.iterator] = function () {
			return [1, 2, 3].values();
		};
		return count(map);
	},
	"borrowed keys on an unbranded receiver"() {
		try {
			count({ keys: Map.prototype.keys });
		} catch (error) {
			return error.name;
		}
	},
};

const scenario = process.env.KEYS_PROJECTION_CASE;
if (scenario === "list") console.log(Object.keys(scenarios).join("\n"));
else console.log(JSON.stringify(scenarios[scenario]()));
