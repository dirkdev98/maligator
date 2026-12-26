"use strict";
let log = [];
const traced = {
	ownKeys(target) {
		log.push("keys");
		return Reflect.ownKeys(target);
	},
	getOwnPropertyDescriptor(target, key) {
		log.push(`own ${String(key)}`);
		return Reflect.getOwnPropertyDescriptor(target, key);
	},
	getPrototypeOf(target) {
		log.push("prototype");
		return Reflect.getPrototypeOf(target);
	},
	has(target, key) {
		log.push(`has ${String(key)}`);
		return Reflect.has(target, key);
	},
};
function show(name, object, visit = () => {}) {
	const seen = [];
	log = [];
	try {
		for (const key in object) {
			seen.push(key);
			visit(key);
		}
	} catch (error) {
		seen.push(error.name);
	}
	console.log(`${name}: ${seen} | ${log.join() || "no trap"}`);
}
const own = (value, enumerable = true) => ({ value, enumerable });
show("inherited", Object.create(new Proxy({ a: 1, b: 2 }, traced)));
show(
	"shadowed",
	Object.setPrototypeOf({ x: 1, a: 2 }, new Proxy({ a: 1, b: 2 }, traced)),
);
show(
	"behind hidden names",
	Object.create(
		new Proxy(
			Object.create({ deep: 1, hidden: 2 }, { a: own(1), hidden: own(1, false) }),
			traced,
		),
	),
);
show("array", Object.setPrototypeOf([1, 2], new Proxy({ length: 3, n: 1 }, traced)));
show(
	"proxy of a proxy",
	new Proxy(Object.create(new Proxy({ q: 1 }, traced), { a: own(1) }), traced),
);
const base = { a: 1, b: 2, c: 3 };
show("deleted", Object.create(new Proxy(base, {})), () => delete base.b);
const receiver = { a: 1, b: 2, c: 3 };
show("deleted in a receiver", new Proxy(receiver, {}), () => delete receiver.b);
const { proxy, revoke } = Proxy.revocable({ a: 1 }, {});
revoke();
show("revoked", Object.create(proxy));
const fail = () => {
	throw new EvalError("trap");
};
for (const trap of ["ownKeys", "getPrototypeOf", "getOwnPropertyDescriptor"])
	show(trap, Object.create(new Proxy({ a: 1 }, { [trap]: fail })));
const cycle = new Proxy({ a: 1 }, { getPrototypeOf: () => cycle });
show("cycle", cycle);
