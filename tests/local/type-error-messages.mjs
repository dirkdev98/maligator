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
		() => {
			const [a] = 5;
			return a;
		},
		() => {
			const [a] = null;
			return a;
		},
		() => {
			const [a] = {};
			return a;
		},
		() => {
			const [a] = -5;
			return a;
		},
		() => Math.max(...undefined),
		() => {
			const list = undefined;
			return Math.max(...list);
		},
		() => {
			const list = null;
			return Math.max(1, ...list);
		},
		() => new Map(5),
		() => new Set(true),
		() => Array.from(undefined),
		() => Array.from({ [Symbol.iterator]: 1 }),
		() => new Uint8Array({ [Symbol.iterator]: 1 }),
		() => Uint8Array.from(null),
		() => Iterator.from(5),
		() => Iterator.concat(5),
		() =>
			[1]
				.values()
				.flatMap(() => 5)
				.next(),
	],
	"names what can't be iterated asynchronously": [
		async () => {
			for await (const x of 5) return x;
		},
		async () => {
			const list = 5;
			for await (const x of list) return x;
		},
		async () => {
			let list;
			for await (const x of list) return x;
		},
		async () => {
			const list = { [Symbol.asyncIterator]: 1 };
			for await (const x of list) return x;
		},
		async () => {
			for await (const x of { [Symbol.asyncIterator]: () => 5 }) return x;
		},
		() => Array.fromAsync(null),
		() => Array.fromAsync({ [Symbol.asyncIterator]: 1 }),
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
	"names a property that can't be written": [
		() => {
			Object.freeze({ a: 1 }).a = 2;
		},
		() => {
			Object.freeze({ a: 1 }).a++;
		},
		() => {
			const key = Symbol("tag");
			Object.freeze({ [key]: 1 })[key] = 2;
		},
		() => {
			class Foo {}
			const foo = new Foo();
			Object.defineProperty(foo, "a", { value: 1 });
			foo.a = 2;
		},
		() => {
			Object.create(Object.freeze({ a: 1 })).a = 2;
		},
		() => {
			Object.freeze([1])[0] = 2;
		},
		() => {
			Object.freeze([1]).length = 2;
		},
		() => {
			"abc"[0] = "z";
		},
		() => {
			"abc".length = 1;
		},
		() => {
			class Foo {
				get g() {
					return 1;
				}
			}
			new Foo().g = 2;
		},
		() => {
			new Map().size = 1;
		},
		() => {
			class A {
				get a() {
					return 1;
				}
			}
			class B extends A {
				run() {
					super.a = 1;
				}
			}
			new B().run();
		},
		() => Object.assign(Object.freeze({ a: 1 }), { a: 2 }),
	],
	"names a property that can't be added": [
		() => {
			Object.freeze({}).a = 1;
		},
		() => {
			Object.freeze({})[Symbol("tag")] = 1;
		},
		() => {
			Object.preventExtensions([1])[1] = 2;
		},
		() => {
			"text".a = 1;
		},
		() => {
			(5).a = 1;
		},
		() => {
			true[Symbol("tag")] = 1;
		},
		() => {
			const list = [1];
			Object.defineProperty(list, "length", { writable: false });
			list[1] = 2;
		},
		() => {
			class A {
				constructor() {
					Object.freeze(this);
				}
			}
			class B extends A {
				x = 1;
			}
			return new B();
		},
		() => Object.assign(Object.freeze({}), { b: 2 }),
		() => Object.defineProperty(Object.freeze({}), "b", { value: 2 }),
		() => Object.defineProperty(Object.freeze([1]), 1, { value: 2 }),
	],
	"names a property that can't be deleted or redefined": [
		() => delete Object.freeze({ a: 1 }).a,
		() => {
			class Foo {}
			return delete Object.freeze(Object.assign(new Foo(), { a: 1 })).a;
		},
		() => delete Object.freeze([1])[0],
		() => delete [].length,
		() => delete "abc"[0],
		() => {
			Object.seal([1, 2]).length = 0;
		},
		() => Object.defineProperty(Object.freeze({ a: 1 }), "a", { value: 2 }),
	],
	"names the element that an array method can't change": [
		() => Object.freeze([1]).push(2),
		() => Object.preventExtensions([1]).push(2),
		() => Array.prototype.push.call(Object.freeze({ length: 0 }), 1),
		() => Object.freeze([1]).pop(),
		() => Object.freeze([1, 2]).shift(),
		() => Object.freeze([1]).unshift(0),
		() => Object.freeze([1, 2]).splice(0, 1),
		() => Object.freeze([2, 1]).sort(),
		() => Object.freeze([2, 1]).reverse(),
		() => Object.freeze([2, 1]).fill(0),
		() => Object.freeze([2, 1]).copyWithin(0, 1),
	],
	"names the trap that refuses a change": [
		() => {
			new Proxy({}, { set: () => false }).a = 2;
		},
		() => delete new Proxy({}, { deleteProperty: () => false }).a,
		() =>
			Object.defineProperty(new Proxy({}, { defineProperty: () => false }), "b", {
				value: 2,
			}),
		() => {
			new Proxy(Object.freeze({ a: 1 }), {}).a = 2;
		},
	],
	"names the callback, receiver or constructor that a built-in can't use": [
		() => [1].values().map(1),
		() => [1].values().reduce({}),
		() => Array.from([1], "text"),
		() => new Promise(),
		() => new Promise({}),
		() => [2, 1].sort(null),
		() => [2, 1].toSorted("text"),
		() => new Uint8Array(2).sort({}),
		() => Reflect.apply(1, null, []),
		() => Reflect.construct({}, []),
		() => Reflect.construct(Map, [], 1),
		() => Function.prototype.call.call(1),
		() => Function.prototype.apply.call({}),
		() => Function.prototype.bind.call(null),
	],
	"names the argument that a built-in can't convert": [
		() => new Map([1]),
		() => new WeakMap(["text"]),
		() => Object.fromEntries([1]),
		() => "a".repeat(-1),
		() => "a".repeat(Infinity),
		() => [1].values().take(-1),
		() => BigInt("x"),
		() => BigInt(1.5),
		() => BigInt(undefined),
		() => BigInt(Symbol("tag")),
	],
	"says what is wrong with a pattern": [
		...[
			"(",
			")",
			"[",
			"a**",
			"*",
			"(?",
			"\\",
			"a{2,1}",
			"[b-a]",
			"(?<n>a)(?<n>b)",
			"(?<n",
			"^*",
		].map((pattern) => () => new RegExp(pattern)),
		...[
			"{1}",
			"a{1",
			"]",
			"\\u{110000}",
			"\\p{Foo}",
			"\\-",
			"[\\d-z]",
			"\\k<n>",
			"\\1",
		].map((pattern) => () => new RegExp(pattern, "u")),
		() => new RegExp("a/b(", "gi"),
		() => new RegExp("a", "gg"),
	],
	"names the circle that JSON can't write": [
		() => {
			const list = [];
			list[0] = list;
			return JSON.stringify(list);
		},
		() => {
			class Foo {}
			const parent = new Foo(),
				child = { text: "a", parent };
			parent.children = [1, child];
			return JSON.stringify({ first: {}, parent }, null, 2);
		},
		...[2, 3, 4, 70].map((links) => () => {
			const start = {};
			let last = start;
			for (let i = 0; i < links; i++) last = last[`k${i}`] = {};
			last.back = start;
			return JSON.stringify(start);
		}),
		() => {
			const start = { map: new Map() };
			start.map.back = start;
			return JSON.stringify(start, (key, value) => value);
		},
		(function () {
			const list = arguments;
			list[0] = { list };
			return () => JSON.stringify(list);
		})(1),
	],
	"names the circle by the properties that JSON took": [
		() => {
			const start = Object.defineProperty({}, "hidden", { value: null, writable: true });
			start.hidden = start;
			start.shown = start;
			return JSON.stringify(start);
		},
		() => {
			const start = { skipped: null, 1: null };
			start.skipped = start[1] = start.taken = start;
			return ["taken", 1].map((name) =>
				messageOf(() => JSON.stringify(start, ["other", name, "skipped"])),
			);
		},
		() => {
			const start = {
				get own() {
					return { list: [0, start] };
				},
			};
			return JSON.stringify({ start });
		},
		() => {
			const start = { early: 1, child: { toJSON: () => ({ made: start }) } };
			return JSON.stringify(start);
		},
		() => {
			const start = { left: null, inner: { replaced: 1 } };
			start.left = start;
			return JSON.stringify(start, (key, value) =>
				key === "left" ? undefined : key === "replaced" ? { start } : value,
			);
		},
		() => {
			const start = {};
			start.proxy = new Proxy([{ start }], {});
			return JSON.stringify(start);
		},
		() => {
			const start = {};
			let last = start;
			for (let i = 0; i < 40; i++) last = last[`k${i}`] = { before: [i] };
			Object.defineProperty(last, "back", { enumerable: true, get: () => [1, start] });
			return JSON.stringify(start);
		},
		() => {
			const start = { outer: { list: [1, {}] } };
			start.outer.list[1].last = {
				toJSON() {
					delete start.outer;
					return { start };
				},
			};
			return JSON.stringify(start);
		},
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
				() => {
					Object.freeze(spy).name = 1;
				},
				() => {
					Object.preventExtensions(Object.create(trapped)).key = 1;
				},
				() => {
					Object.freeze({ constructor: trapped }).constructor = 1;
				},
				() => delete Object.freeze(Object.create(spy, { key: {} })).key,
				() => [1].sort(spy),
				() => {
					const circle = Object.create(spy);
					circle.circle = circle;
					JSON.stringify(circle);
				},
				() => Reflect.construct(trapped, []),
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

const messageOf = async (action) => {
	try {
		return `no error: ${await action()}`;
	} catch (error) {
		return `${error.name}: ${error.message}`;
	}
};
Promise.all(
	Object.entries(groups).map(async ([group, actions]) => [
		group,
		await Promise.all(actions.map(messageOf)),
	]),
).then((messages) => console.log(JSON.stringify(Object.fromEntries(messages))));
