"use strict";
// Copying, wrapping and freezing a built-in behaves as in Node, whose output is the
// reference.
function show(label, callback) {
	let result;
	try {
		result = callback();
	} catch (error) {
		result = error.name;
	}
	console.log(
		label + ": " + (typeof result === "string" ? result : JSON.stringify(result)),
	);
}

function attributes(object, key) {
	const found = Reflect.getOwnPropertyDescriptor(object, key);
	return ["writable", "enumerable", "configurable", "get", "set"]
		.filter((name) => found[name])
		.join("+");
}

const originals = [
	[globalThis, "Date"],
	[globalThis, "NaN"],
	[Math, "max"],
	[Math, "PI"],
	[Math, Symbol.toStringTag],
	[Math.max, "name"],
	[Math.max, "length"],
	[Function.prototype, "length"],
	[Array, "prototype"],
	[Array.prototype, "length"],
	[Array.prototype, "map"],
	[Array.prototype, Symbol.unscopables],
	[Array.prototype[Symbol.unscopables], "flat"],
	[Map.prototype, "size"],
	[Object.prototype, "__proto__"],
	[RegExp, "input"],
	[String.prototype, "length"],
	[Temporal, "Now"],
	[Intl, "NumberFormat"],
];
for (const [object, key] of originals) {
	const saved = Object.getOwnPropertyDescriptor(object, key);
	show(String(key), () => attributes(object, key));
	show(String(key) + " in the list", () => {
		const { value, get, ...rest } = Object.getOwnPropertyDescriptors(object)[key];
		return Object.keys(rest).filter((name) => rest[name]);
	});
	show(String(key) + " restored", () => {
		Object.defineProperty(object, key, saved);
		Object.defineProperty(new Proxy(object, {}), key, saved);
		return [Reflect.defineProperty(object, key, {}), attributes(object, key)];
	});
}

show("copy then change", () => {
	const copy = Object.create(null, Object.getOwnPropertyDescriptors(Math));
	copy.max = () => 7;
	return [copy.max(1), delete copy.min, copy.min === undefined, copy.floor(1.5)];
});
show("copy then redefine", () => {
	const copy = {};
	for (const key of Reflect.ownKeys(Temporal))
		Object.defineProperty(copy, key, Object.getOwnPropertyDescriptor(Temporal, key));
	Object.defineProperty(copy, "Now", { value: 1, configurable: true });
	return copy.Now;
});
show("copy of a constructor", () => {
	function Copy() {}
	const { prototype, ...statics } = Object.getOwnPropertyDescriptors(Array);
	Object.defineProperties(Copy, statics);
	Copy.from = () => 3;
	return [Copy.name, Copy.from(), Copy.isArray([])];
});

const traps = {
	get: () => () => 9,
	set: () => true,
	has: () => false,
	deleteProperty: () => true,
	defineProperty: () => true,
	getOwnPropertyDescriptor: () => ({
		value: 1,
		writable: true,
		enumerable: true,
		configurable: true,
	}),
};
for (const [name, target, key] of [
	["Math", Math, "max"],
	["Date", Date, "now"],
	["globalThis", globalThis, "Date"],
	["Math.max", Math.max, "name"],
	["PI", Math, "PI"],
	["Date.prototype", Date, "prototype"],
]) {
	const proxy = new Proxy(target, traps);
	show(name + " get", () => proxy[key]());
	show(name + " set", () => Reflect.set(proxy, key, 1));
	show(name + " has", () => key in proxy);
	show(name + " delete", () => delete proxy[key]);
	show(name + " define", () => Reflect.defineProperty(proxy, key, { value: 1 }));
	show(name + " descriptor", () => attributes(proxy, key));
	show(name + " hidden", () => {
		const hiding = new Proxy(target, { getOwnPropertyDescriptor() {} });
		return Object.hasOwn(hiding, key);
	});
}
show("getters of a prototype", () => new Proxy(Array.prototype, traps).map());
show("keys", () => {
	const fixed = Reflect.ownKeys(Math).filter((key) => /^[A-Z]/.test(String(key)));
	return Reflect.ownKeys(new Proxy(Math, { ownKeys: () => [...fixed, "a"] })).length;
});
show("missing fixed key", () => Reflect.ownKeys(new Proxy(Math, { ownKeys: () => [] })));
show("construct", () => {
	const Fixed = new Proxy(Date, {
		get: (target, key) => (key === "now" ? () => 5 : Reflect.get(target, key)),
		construct: (target, args) => Reflect.construct(target, args.length ? args : [5]),
	});
	return [Fixed.now(), new Fixed().getTime()];
});

show("heirs", () => {
	const math = Object.create(Math);
	math.max = () => 4;
	const world = Object.create(globalThis);
	world.Date = 5;
	const receiver = {};
	return [
		math.max(),
		world.Date,
		typeof Date,
		Reflect.set(Math, "min", 6, receiver),
		receiver.min,
		Reflect.set(Math, "PI", 6, receiver),
	];
});

function integrity(object) {
	return [Object.isSealed(object), Object.isFrozen(object)];
}
show("untouched", () =>
	[Math, Math.max, Date, Array.prototype, String.prototype, globalThis].map(integrity),
);

// Each write runs before and after the freeze, from the same place, so a cache or a
// compiled assumption of the first round has to give way.
class Named {
	constructor(name) {
		this.toString = name;
	}
}
const writes = {
	assignment(object) {
		object.toString = 1;
		return object.toString;
	},
	computed(object, key) {
		object[key] = 2;
		return object[key];
	},
	reflection: (object, key) => Reflect.set(object, key, 3),
	assign: (object, key) => Object.assign(object, { [key]: 4 })[key],
	"literal assign": (object) => Object.assign(object, { toString: 5 }).toString,
	constructor: () => new Named(6).toString,
	definition: (object, key) => Object.defineProperty(object, key, { value: 7 })[key],
	literal: () => ({ toString: 8 }).toString,
	spread: (object, key) => ({ ...{ [key]: 9 } })[key],
	json: () => JSON.parse('{"toString":10}').toString,
	field: () =>
		new (class {
			toString = 11;
		})().toString,
};
function writeAll(label) {
	for (const [name, write] of Object.entries(writes)) {
		show(label + " " + name, () => {
			let last;
			for (let round = 0; round < 50; round++) last = write({}, "toString");
			return last;
		});
	}
}

writeAll("before the freeze");
Object.freeze(Object.prototype);
show("frozen Object.prototype", () => [
	integrity(Object.prototype),
	attributes(Object.prototype, "toString"),
	attributes(Object.prototype, "__proto__"),
]);
writeAll("after the freeze");

Object.seal(Math);
show("sealed Math", () => {
	const inheritedMax = Math.max;
	const child = Object.create(Math);
	child.max = 1;
	return [
		integrity(Math),
		attributes(Math, "max"),
		attributes(Math, "PI"),
		Object.getOwnPropertyDescriptor(child, "max"),
		Math.max === inheritedMax,
	];
});
Object.freeze(Math);
show("frozen Math", () => [integrity(Math), attributes(Math, "max")]);
show("heir of frozen Math", () => (Object.create(Math).max = 1));
show("get over frozen Math", () => new Proxy(Math, traps).max());
show("widened", () => [
	Reflect.defineProperty(Object.create(Math), "max", { writable: true }),
	Math.max(1, 2),
]);

Object.freeze(Array);
show("frozen Array", () => [
	integrity(Array),
	attributes(Array, "from"),
	Array.from("ab"),
]);
Object.freeze(Array.prototype);
show("frozen Array.prototype", () => [
	integrity(Array.prototype),
	attributes(Array.prototype, "length"),
	attributes(Array.prototype, "map"),
	[1].map((value) => value + 1),
]);
show("heir of a frozen length", () => (Object.create(Array.prototype).length = 1));
Object.freeze(String.prototype);
show("frozen String.prototype", () => [
	integrity(String.prototype),
	attributes(String.prototype, "length"),
	"a".concat("b"),
]);
Object.freeze(new Proxy(Reflect, {}));
show("frozen through a proxy", () => [integrity(Reflect), attributes(Reflect, "get")]);
Object.defineProperty(JSON, "parse", { writable: false });
show("only read-only", () => [attributes(JSON, "parse"), integrity(JSON)]);
Object.defineProperty(globalThis, "Date", { writable: false, configurable: false });
show("fixed binding", () => [attributes(globalThis, "Date"), typeof new Date()]);
show("heir of a fixed binding", () => (Object.create(globalThis).Date = 1));
