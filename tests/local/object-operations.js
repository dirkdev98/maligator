// Prints one JSON line per case: its name, the operations it saw in order, and its
// result or the name of the error it throws.
var seen = [];
function observe(name, run) {
	seen = [];
	let result;
	try {
		result = run();
	} catch (error) {
		result = error?.name ?? "thrown " + String(error);
	}
	console.log(JSON.stringify([name, seen.join(","), result ?? null]));
}
function note(entry, value) {
	seen.push(entry);
	return value;
}
/** The object `run` throws. */
function thrownBy(run) {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("nothing was thrown");
}
/** A proxy that logs every trap it forwards. */
function logged(target, label) {
	return new Proxy(
		target,
		new Proxy(
			{},
			{
				get(_, trap) {
					return (...args) => {
						const key = typeof args[1] === "string" ? " " + args[1] : "";
						note(label + "." + trap + key);
						return Reflect[trap](...args);
					};
				},
			},
		),
	);
}
const describeOwn = (object, key) => {
	const own = Reflect.getOwnPropertyDescriptor(object, key);
	return own && [own.value, own.writable, own.enumerable, own.configurable];
};

// Proxy invariants.
function fixed(value) {
	return Object.defineProperty({}, "fixed", { value });
}
const lies = {
	"a hidden property": () => undefined,
	"a changed value": () => ({ value: 2 }),
	"a configurable property": () => ({ value: 1, configurable: true }),
	"a writable property": () => ({ value: 1, writable: true }),
	"an accessor": () => ({ get() {} }),
	"a primitive descriptor": () => 1,
	"the truth": () => ({ value: 1 }),
};
for (const [lie, getOwnPropertyDescriptor] of Object.entries(lies)) {
	const proxy = new Proxy(fixed(1), { getOwnPropertyDescriptor });
	observe("Object reports " + lie, () => Object.getOwnPropertyDescriptor(proxy, "fixed"));
	observe("Object.hasOwn sees " + lie, () => Object.hasOwn(proxy, "fixed"));
	observe("spread reads " + lie, () => Object.keys({ ...proxy }));
}
observe("a configurable property may be hidden", () => {
	const proxy = new Proxy({ open: 1 }, { getOwnPropertyDescriptor() {} });
	return [Object.getOwnPropertyDescriptor(proxy, "open") === undefined, proxy.open];
});
observe("a property of a non-extensible target may not be hidden", () => {
	const target = Object.preventExtensions({ open: 1 });
	return Object.hasOwn(new Proxy(target, { getOwnPropertyDescriptor() {} }), "open");
});
observe("an absent property may not be invented as fixed", () =>
	Object.getOwnPropertyDescriptor(
		new Proxy(
			{},
			{ getOwnPropertyDescriptor: () => ({ value: 1, configurable: false }) },
		),
		"absent",
	),
);
observe(
	"get may not change a fixed value",
	() => new Proxy(fixed(1), { get: () => 2 }).fixed,
);
observe(
	"get may repeat a fixed value",
	() => new Proxy(fixed(1), { get: () => 1 }).fixed,
);
observe(
	"has may not deny a fixed property",
	() => "fixed" in new Proxy(fixed(1), { has: () => false }),
);
observe("set may not claim to change a fixed value", () =>
	Reflect.set(new Proxy(fixed(1), { set: () => true }), "fixed", 2),
);
observe("deleteProperty may not claim to delete a fixed property", () =>
	Reflect.deleteProperty(new Proxy(fixed(1), { deleteProperty: () => true }), "fixed"),
);
observe("ownKeys may not omit a fixed property", () =>
	Reflect.ownKeys(new Proxy(fixed(1), { ownKeys: () => [] })),
);
observe("getPrototypeOf may not lie for a non-extensible target", () =>
	Reflect.getPrototypeOf(
		new Proxy(Object.preventExtensions({}), { getPrototypeOf: () => null }),
	),
);
observe("a trap's exception keeps its identity", () => {
	const thrown = { own: true };
	const proxy = new Proxy(fixed(1), {
		getOwnPropertyDescriptor() {
			throw thrown;
		},
	});
	return [
		thrownBy(() => Object.getOwnPropertyDescriptor(proxy, "fixed")) === thrown,
		thrownBy(() => ({ ...new Proxy(proxy, {}) })) === thrown,
		thrownBy(
			() => Object.hasOwn(Object.create(proxy), "fixed") || proxy.hasOwnProperty("fixed"),
		) === thrown,
	];
});

// A prototype that changes while a lookup runs.
function layered() {
	const first = {
		get swap() {
			Object.setPrototypeOf(this, second);
			return note("getter", this.label);
		},
		get label() {
			return "first label";
		},
		method() {
			return ["first", this];
		},
		value: "first",
	};
	const second = {
		get swap() {
			return "second swap";
		},
		get label() {
			return "second label";
		},
		method() {
			return ["second", this];
		},
		value: "second",
	};
	return { first, second, object: Object.create(first) };
}
const swapOf = (object) => object.swap;
const valueOf = (object) => object.value;
const callMethod = (object) => object.method();
observe("a getter that replaces the prototype sees the new one", () => {
	const { object, second } = layered();
	return [object.swap, Object.getPrototypeOf(object) === second, object.swap];
});
observe("warm reads follow a getter that replaces the prototype", () => {
	const results = new Set();
	for (let round = 0; round < 200; round++) {
		const { object } = layered();
		const before = valueOf(object) + callMethod(object)[0];
		const swapped = swapOf(object);
		const [label, receiver] = callMethod(object);
		results.add([before, swapped, valueOf(object), label, receiver === object].join());
	}
	seen = [];
	return [...results];
});
observe("a computed key that replaces the prototype runs before the lookup", () => {
	const { object, second } = layered();
	return object[
		{
			toString() {
				Object.setPrototypeOf(object, second);
				return note("key", "value");
			},
		}
	];
});
observe("an argument that replaces the prototype runs after the method is read", () => {
	const { object, second } = layered();
	const swap = () => note("argument", Object.setPrototypeOf(object, second));
	const [label, receiver] = object.method(swap());
	return [label, receiver === object, object.method()[0]];
});
observe("a setter that replaces the prototype runs once", () => {
	const second = {
		set x(value) {
			note("second " + value);
		},
	};
	const first = {
		set x(value) {
			note("first " + value);
			Object.setPrototypeOf(this, second);
		},
	};
	const object = Object.create(first);
	for (let i = 0; i < 3; i++) object.x = i;
	return Reflect.ownKeys(object);
});
observe("a handler gains, changes and loses a trap between two reads", () => {
	const handler = {};
	const proxy = new Proxy({ kept: "target" }, handler);
	const read = () => proxy.kept;
	const answers = [read(), read()];
	handler.get = () => "own";
	answers.push(read(), read());
	handler.get = () => "changed";
	answers.push(read());
	delete handler.get;
	answers.push(read());
	const shared = {};
	Object.setPrototypeOf(handler, shared);
	answers.push(read(), read());
	shared.get = () => "inherited";
	answers.push(read(), read());
	Object.defineProperty(shared, "get", { get: () => note("asked", () => "computed") });
	answers.push(read(), read());
	return answers;
});
observe("a proxy over an array reads its positions as text", () => {
	const list = ["a", , "c"];
	const proxy = new Proxy(list, { get: (target, key) => [typeof key, target[key]] });
	return [0, 1, 2, 3, "length"].map((key) => proxy[key]);
});
observe("only the printed form of a position names an element", () => {
	const read = (list, key) => list[key];
	const keys = [
		"0",
		"1",
		"2",
		"10",
		"00",
		"01",
		"+1",
		" 1",
		"1.0",
		"1e0",
		"-0",
		"",
		"4294967295",
	];
	const plain = ["a", "b"];
	plain["01"] = "name";
	plain[4294967295] = "past the last";
	const parent = Object.setPrototypeOf({ 1: "inherited", 2: "also" }, Array.prototype);
	const child = Object.setPrototypeOf(["a", , "c"], parent);
	const getter = Object.defineProperty(["a"], "0", { get: () => note("getter", "got") });
	return [plain, child, getter].map((list) => keys.map((key) => read(list, key) ?? null));
});
observe("a proxy prototype sees the first receiver", () => {
	const prototype = new Proxy(
		{},
		{
			get(target, key, receiver) {
				Object.setPrototypeOf(receiver, { x: "after" });
				return note(key, receiver === object);
			},
		},
	);
	const object = Object.create(Object.create(prototype));
	return [object.x, object.x];
});
observe("a getter that throws leaves its prototype change", () => {
	const thrown = {};
	const after = { x: "after" };
	const object = Object.create({
		get x() {
			Object.setPrototypeOf(this, after);
			throw thrown;
		},
	});
	return [thrownBy(() => object.x) === thrown, object.x];
});

// Assignment through a receiver.
observe("a receiver's nonwritable property refuses the value", () => {
	const target = { x: 1 };
	const receiver = Object.defineProperty({}, "x", { value: "kept", configurable: true });
	return [Reflect.set(target, "x", 2, receiver), target.x, describeOwn(receiver, "x")];
});
observe("a receiver's accessor refuses the value without running", () => {
	const receiver = {
		set x(value) {
			note("setter " + value);
		},
	};
	return Reflect.set({ x: 1 }, "x", 2, receiver);
});
observe("a receiver's writable property keeps its attributes", () => {
	const target = { x: 1 };
	const receiver = Object.defineProperty({}, "x", { value: "old", writable: true });
	return [Reflect.set(target, "x", 2, receiver), target.x, describeOwn(receiver, "x")];
});
observe("a new receiver property is appended with default attributes", () => {
	const target = Object.defineProperty({}, "x", { value: 1, writable: true });
	const receiver = { a: 1, b: 2 };
	return [
		Reflect.set(target, "x", 2, receiver),
		Reflect.ownKeys(receiver),
		describeOwn(receiver, "x"),
	];
});
observe("a nonwritable target property refuses before the receiver", () =>
	Reflect.set(
		Object.defineProperty({}, "x", { value: 1 }),
		"x",
		2,
		logged({}, "receiver"),
	),
);
observe("a non-extensible receiver refuses a new property", () =>
	Reflect.set({ x: 1 }, "x", 2, Object.preventExtensions({})),
);
observe("a primitive receiver refuses the value", () => Reflect.set({ x: 1 }, "x", 2, 1));
observe("a proxy receiver only learns the value", () => {
	const receiver = new Proxy(
		{ x: "old" },
		{
			getOwnPropertyDescriptor(target, key) {
				note("get own " + key);
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
			defineProperty(target, key, descriptor) {
				note("define " + key + " " + JSON.stringify(descriptor));
				return Reflect.defineProperty(target, key, descriptor);
			},
		},
	);
	return [Reflect.set({ x: 1 }, "x", 2, receiver), receiver.x];
});
observe("a setter gets the receiver", () => {
	const receiver = {};
	const target = {
		set x(value) {
			note("set " + value, 0);
			this.stored = this === receiver;
		},
	};
	return [Reflect.set(target, "x", 2, receiver), receiver];
});
observe("super assignment throws for a nonwritable own property", () => {
	const object = {
		__proto__: { x: "inherited" },
		write(value) {
			super.x = value;
		},
	};
	Object.defineProperty(object, "x", { value: "kept" });
	const error = thrownBy(() => {
		"use strict";
		object.write(2);
	});
	return [error instanceof TypeError, object.x, Object.getPrototypeOf(object).x];
});
observe("a warm assignment stops at an inherited nonwritable property", () => {
	const prototype = { x: 0 };
	const write = (object) => {
		"use strict";
		object.x = 1;
		return Reflect.ownKeys(object).join();
	};
	const before = new Set();
	for (let i = 0; i < 50; i++) before.add(write(Object.create(prototype)));
	Object.defineProperty(prototype, "x", { writable: false });
	return [
		[...before],
		thrownBy(() => write(Object.create(prototype))) instanceof TypeError,
	];
});
observe("an assignment through two proxies runs the traps in order", () => {
	const target = { x: 1 };
	const outer = logged(logged(target, "inner"), "outer");
	outer.x = 2;
	return target.x;
});

// Class evaluation and construction.
observe("class elements are evaluated in order", () => {
	const key = (name) => note("key " + name, name);
	class Base {
		inherited = note("base field", 1);
		set shadowed(value) {
			note("setter " + value);
		}
		constructor() {
			note("base constructor sees " + Reflect.ownKeys(this).join("+"));
		}
	}
	class Derived extends Base {
		[key("b")] = note("field b", this.#method());
		static [key("s")] = note("static s", 1);
		shadowed = note("field shadowed", "own");
		#value = note("private field", 2);
		static {
			note("static block sees " + this.s);
		}
		[key("a")] = note("field a", this.#value);
		static [key("m")]() {}
		0 = note("field 0", 0);
		#method() {
			return "private method";
		}
		constructor() {
			note("before super");
			super();
			note("after super");
		}
	}
	note("evaluated");
	const instance = new Derived();
	return [
		Reflect.ownKeys(instance),
		describeOwn(instance, "shadowed"),
		instance.b,
		Reflect.ownKeys(Derived),
	];
});
observe("a throwing field initializer keeps the exception's identity", () => {
	const thrown = {};
	let half;
	class Base {
		constructor() {
			half = this;
		}
	}
	class Failing extends Base {
		first = 1;
		second = (() => {
			throw thrown;
		})();
		third = 3;
	}
	return [thrownBy(() => new Failing()) === thrown, Reflect.ownKeys(half)];
});
observe("bound and derived constructors pass newTarget on", () => {
	const targets = [];
	class Base {
		constructor(...args) {
			targets.push([
				new.target.name,
				args,
				Object.getPrototypeOf(this) === new.target.prototype,
			]);
		}
	}
	class Derived extends Base {}
	function Other() {}
	const Bound = Derived.bind({ ignored: true }, 1);
	new Bound(2);
	Reflect.construct(Bound, [3], Other);
	Reflect.construct(Bound, [4], Bound);
	return [targets, new Bound() instanceof Bound, "prototype" in Bound];
});
observe("a bound newTarget without a prototype falls back to the intrinsic", () => {
	function Target() {}
	const made = Reflect.construct(Array, [1, 2], Target.bind());
	return [Object.getPrototypeOf(made) === Array.prototype, made];
});
observe("newTarget's prototype getter runs before a constructor's body", () => {
	const prototype = {};
	const newTarget = Object.defineProperty(function () {}.bind(), "prototype", {
		get: () => note("prototype", prototype),
	});
	class Base {
		constructor() {
			note("body");
		}
	}
	return Object.getPrototypeOf(Reflect.construct(Base, [], newTarget)) === prototype;
});
observe("a derived constructor's result decides", () => {
	const replacement = {};
	class Base {}
	class Returns extends Base {
		constructor(value) {
			super();
			return value;
		}
	}
	return [
		new Returns(replacement) === replacement,
		new Returns(undefined) instanceof Returns,
		thrownBy(() => new Returns(1)) instanceof TypeError,
	];
});
observe("an array method asks its receiver for a species", () => {
	class Listed extends Array {
		static get [Symbol.species]() {
			return note("species", Plain);
		}
	}
	class Plain extends Array {
		constructor(...args) {
			super(...args);
			note("constructed " + args.join());
		}
	}
	const list = Listed.of(3, 1, 2);
	const mapped = list.map((value) => value * 2);
	return [
		mapped instanceof Plain,
		mapped instanceof Listed,
		mapped,
		list.slice(1).constructor === Plain,
	];
});
observe("a species of null falls back to Array", () => {
	class Listed extends Array {
		static [Symbol.species] = null;
	}
	return Object.getPrototypeOf(Listed.of(1).concat([2])) === Array.prototype;
});
