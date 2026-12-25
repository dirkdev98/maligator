const groups = {
	"names the key of a read from null or undefined": [
		() => null.name,
		() => undefined.name,
		() => {
			const list = null;
			return list[0];
		},
		() => {
			const list = undefined;
			return list[1.5];
		},
		() => {
			const key = "dynamic",
				from = null;
			return from[key];
		},
		() => {
			const key = Symbol("tag"),
				from = null;
			return from[key];
		},
		() => {
			const config = {};
			return config.db.host;
		},
		() => {
			const user = undefined;
			user.save();
		},
		() => {
			const list = undefined;
			list[0]();
		},
		() => {
			const text = "abc";
			return text.missing.length;
		},
		() => {
			const n = null;
			return n["quo'te"] + n[""];
		},
		() => {
			const key = "k".repeat(300),
				from = null;
			return from[key];
		},
	],
	"names the key of a write to null or undefined": [
		() => {
			const from = null;
			from.name = 1;
		},
		() => {
			const from = undefined;
			from[0] = 1;
		},
		() => {
			const from = null,
				key = Symbol("tag");
			from[key] = 1;
		},
		() => {
			const from = {};
			from.a.b = 1;
		},
		() => {
			const from = null;
			from.count++;
		},
		() => {
			const from = null;
			delete from.name;
		},
	],
	"names the property that a pattern can't take": [
		() => {
			const { a } = null;
			return a;
		},
		() => {
			const { a } = undefined;
			return a;
		},
		() => {
			const options = { db: null };
			const { host } = options.db;
			return host;
		},
		() => {
			const {
				a: { b },
			} = {};
			return b;
		},
		() => (({ a }) => a)(),
		() => {
			let a;
			({ a } = null);
			return a;
		},
		() => {
			const {} = null;
		},
	],
	"names what a call can't call": [
		() => {
			let callback;
			callback();
		},
		() => {
			const o = {};
			o.missing();
		},
		() => {
			const o = { list: {} };
			o.list.push(1);
		},
		() => {
			const o = {};
			o["a-b"]();
		},
		() => {
			const o = {},
				key = "k";
			o[key]();
		},
		() => {
			const o = {};
			o?.missing();
		},
		() => {
			const o = {};
			o.missing(...[1]);
		},
		() => {
			const o = {};
			o.missing`text`;
		},
		() => {
			const o = {};
			(0, o.missing)();
		},
		() => {
			const o = {};
			(o.a || o.b)();
		},
		() => {
			const make = () => 1;
			make(1, 2)();
		},
		() => {
			const o = { naïve: {} };
			o.naïve.é();
		},
		() => {
			const o = {};
			o["\u0001\u0002"]();
		},
		() => {
			new Map().get("key")();
		},
		() => {
			class A {}
			class B extends A {
				run() {
					super.missing();
				}
			}
			new B().run();
		},
		() => {
			1();
		},
	],
	"names what new can't construct": [
		() => {
			let Missing;
			new Missing();
		},
		() => {
			const o = {};
			new o.Missing(1);
		},
		() => {
			const arrow = () => 1;
			new arrow();
		},
		() => {
			new 5();
		},
	],
	"names what can't be iterated": [
		() => {
			const list = {};
			for (const x of list) return x;
		},
		() => {
			const o = {};
			for (const x of o.items) return x;
		},
		() => {
			let list;
			return [...list];
		},
		() => {
			const list = 5;
			return [...list];
		},
		() => {
			const list = 5;
			return Math.max(...list);
		},
		() => {
			const pair = undefined;
			const [first] = pair;
			return first;
		},
		() => {
			let a;
			[a] = 5;
			return a;
		},
		() => (([a]) => a)(),
		() => new Map(5),
		() => new Set(true),
	],
	"names the private member that an object lacks": [
		() => {
			class A {
				#p = 1;
				static read(o) {
					return o.#p;
				}
			}
			return A.read({});
		},
		() => {
			class A {
				#p = 1;
				static read(o) {
					return o.#p;
				}
			}
			return A.read(null);
		},
		() => {
			class A {
				#p = 1;
				static write(o) {
					o.#p = 2;
				}
			}
			A.write({});
		},
		() => {
			class A {
				#p = 1;
				static write(o) {
					o.#p = 2;
				}
			}
			A.write(undefined);
		},
		() => {
			class A {
				#p = 1;
				run() {
					this.#p();
				}
			}
			new A().run();
		},
		() => {
			class A {
				#p;
				static has(o) {
					return #p in o;
				}
			}
			return A.has(1);
		},
	],
	"names the operands of in and instanceof": [
		() => {
			const target = null;
			return "key" in target;
		},
		() => {
			const target = "text";
			return "key" in target;
		},
		() => {
			const target = 5;
			return Symbol("tag") in target;
		},
		() => {
			const Missing = undefined;
			return {} instanceof Missing;
		},
		() => {
			const Missing = {};
			return {} instanceof Missing;
		},
		() => {
			const arrow = () => 1;
			return {} instanceof arrow;
		},
	],
	"names a callback that isn't a function": [
		() => [1].map(),
		() => [1].reduce(3),
		() => [1].forEach("text"),
		() => new Uint8Array(1).forEach({}),
		() => new Map([[1, 2]]).forEach(null),
		() => new Set([1]).forEach(Symbol("tag")),
		() => Object.groupBy([1]),
	],
	"runs no code of the program": [
		() => {
			let calls = 0;
			const count = () => String(calls++);
			const spy = {
				toString: count,
				[Symbol.toPrimitive]: count,
				get constructor() {
					return count();
				},
				get name() {
					return count();
				},
			};
			const trapped = new Proxy(
				{},
				{ get: count, getPrototypeOf: () => (count(), null) },
			);
			let list;
			for (const attempt of [
				() => list[spy],
				() => {
					list[trapped] = 1;
				},
				() => [1].map(spy),
				() => [1].map(trapped),
				() => (0, [spy][0])(),
			])
				try {
					attempt();
				} catch (error) {
					if (!(error instanceof TypeError)) throw error;
				}
			throw new TypeError(`${calls} calls`);
		},
	],
};

const messageOf = (action) => {
	try {
		return `no error: ${action()}`;
	} catch (error) {
		return `${error.name}: ${error.message}`;
	}
};
console.log(
	JSON.stringify(
		Object.fromEntries(
			Object.entries(groups).map(([group, actions]) => [group, actions.map(messageOf)]),
		),
	),
);
