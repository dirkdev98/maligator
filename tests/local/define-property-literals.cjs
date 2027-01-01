// Each scenario changes what `Object.defineProperty` or its descriptor inherits, then
// defines properties with literal descriptors and prints what they became.
const define = Object.defineProperty;
const describe = Object.getOwnPropertyDescriptor;
const shared = Object.prototype;
const events = [];
const show = (object, name) => {
	const found = describe(object, name);
	return found === undefined
		? null
		: Object.entries(found).map(
				([key, value]) => `${key}:${typeof value === "function" ? value.name : value}`,
			);
};
const key = (name, coerced) => ({
	toString() {
		events.push(`key ${name}`);
		coerced?.();
		return name;
	},
});
const inherit = (name, get) =>
	define(shared, name, { __proto__: null, get, configurable: true });

const scenarios = {
	ordinary() {},
	inheritedData() {
		shared.enumerable = true;
		shared.writable = "yes";
	},
	inheritedGetters() {
		for (const name of ["writable", "configurable", "enumerable"])
			inherit(name, function () {
				events.push(`${name} of ${Reflect.ownKeys(this)}`);
				return name !== "writable";
			});
	},
	collectingGetter() {
		inherit("configurable", function () {
			let junk = [];
			for (let index = 0; index < 400; index++) junk.push({ index });
			return junk.length === 400;
		});
	},
	throwingGetter() {
		inherit("writable", () => {
			throw new RangeError("inherited");
		});
	},
	replaced() {
		Object.defineProperty = function (object, name, descriptor) {
			events.push(
				`replaced ${Reflect.ownKeys(descriptor)} ${Object.getPrototypeOf(descriptor) === shared}`,
			);
			return define(object, name, descriptor);
		};
	},
	notCallable() {
		Object.defineProperty = undefined;
	},
};

const uses = {
	data: (object) =>
		Object.defineProperty(object, key("data"), { value: 1, enumerable: true }),
	accessor: (object) =>
		Object.defineProperty(object, key("accessor"), {
			get() {
				return 2;
			},
			set: undefined,
		}),
	empty: (object) => Object.defineProperty(object, key("empty"), {}),
	changedByKey: (object) =>
		Object.defineProperty(
			object,
			key("changedByKey", () => {
				shared.configurable = true;
			}),
			{ value: 3 },
		),
	refused: (object) =>
		Object.defineProperty(Object.freeze(object), key("refused"), { value: 4 }),
	several: (object) =>
		Object.defineProperties(object, {
			several: { value: 5, writable: true },
			size: {
				get() {
					return 6;
				},
				configurable: true,
			},
			lid: { value: 7, enumerable: true, configurable: true },
		}),
	repeated() {
		class Named {
			constructor(first) {
				this.first = first;
			}
		}
		const add = {
			hidden: (made, value) =>
				Object.defineProperty(made, "added", { value, configurable: true }),
			shown: (made, value) =>
				Object.defineProperty(made, "added", {
					value,
					enumerable: true,
					configurable: true,
					writable: true,
				}),
			minified: (made, value) =>
				Object.defineProperty(made, "added", { writable: !1, value, enumerable: !0 }),
			cut: (made, value) =>
				Object.defineProperty(made, "was added".slice(4), { value, writable: true }),
			asked: (made, value, enumerable) =>
				Object.defineProperty(made, "added", { value, enumerable }),
			bare: (made) => Object.defineProperty(made, "added", { enumerable: true }),
		};
		const states = {
			fresh: (made) => made,
			assigned: (made) => Object.assign(made, { added: "own" }),
			locked: (made) => Object.freeze(made),
			parent: (made) => (Object.create(made), made),
			setter: (made) =>
				Object.setPrototypeOf(made, {
					set added(value) {
						events.push(`setter ${value}`);
					},
				}),
		};
		const makes = [() => ({}), () => ({ first: 1 }), () => new Named(1), () => [1]];
		const counts = {};
		for (let round = 0; round < 4; round++)
			for (const make of makes)
				for (const [state, change] of Object.entries(states))
					for (const [how, define] of Object.entries(add)) {
						const made = change(make());
						let result;
						try {
							define(made, round, round % 2 === 0);
							made.after = round;
							result = `${Object.keys(made)} ${show(made, "added")}`;
						} catch (error) {
							result = error.constructor.name;
						}
						(counts[`${state} ${how}`] ??= new Set()).add(result);
					}
		for (const [name, results] of Object.entries(counts))
			events.push(`${name}: ${[...results].join(" | ")}`);
		return undefined;
	},
	created(object) {
		const made = Object.create(object, {
			mass: { value: 8 },
			lid: { value: 9, writable: true, enumerable: true, configurable: true },
		});
		events.push(`created ${show(made, "mass")} ${show(made, "lid")}`);
		return Object.getPrototypeOf(made);
	},
};

const outcomes = {};
scenarios[process.env.DEFINE_CASE]();
for (const [name, use] of Object.entries(uses)) {
	const object = {};
	let outcome;
	try {
		outcome = use(object) === object;
	} catch (error) {
		outcome = error.constructor.name;
	}
	outcomes[name] = [outcome, ...Reflect.ownKeys(object).map((own) => show(object, own))];
}
for (const name of ["enumerable", "writable", "configurable"]) delete shared[name];
Object.defineProperty = define;
console.log(JSON.stringify({ events, outcomes }));
