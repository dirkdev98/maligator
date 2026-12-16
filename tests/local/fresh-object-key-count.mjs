const scenarios = {
	"initializer order"() {
		const order = [];
		function visit(value) {
			order.push(value);
			return value;
		}
		const count = Object.keys({ first: visit(1), second: visit(2) }).length;
		return [count, order];
	},
	"duplicate string and numeric keys"() {
		const order = [];
		const count = Object.keys({ 1: order.push(1), 1: order.push(2) }).length;
		return [count, order];
	},
	"accessor and method names"() {
		return Object.keys({
			get value() {
				throw new Error("getter ran");
			},
			set value(_) {},
			method() {},
		}).length;
	},
	"prototype setter and shorthand"() {
		const __proto__ = { inherited: true };
		return Object.keys({ __proto__: __proto__, __proto__ }).length;
	},
	"computed-key coercion"() {
		const order = [];
		const key = {
			toString() {
				order.push("key");
				return "name";
			},
		};
		const count = Object.keys({ [key]: order.push("value") }).length;
		return [count, order];
	},
	"spread getter"() {
		const order = [];
		const source = {
			get name() {
				return order.push("get");
			},
		};
		const count = Object.keys({ ...source, extra: true }).length;
		return [count, order];
	},
	"replaced keys sees the original record"() {
		Object.keys = (object) => Array(object.first + object.second).fill(0);
		return Object.keys({ first: 1, second: 2 }).length;
	},
};

const scenario = process.env.KEY_COUNT_CASE;
if (scenario === "list") console.log(Object.keys(scenarios).join("\n"));
else console.log(JSON.stringify(scenarios[scenario]()));
