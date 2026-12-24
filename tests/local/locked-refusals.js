// What the lock still refuses, with the message of each kind. The file runs as a
// script, in strict and in sloppy mode, and prints the same in both.
function refusal(callback) {
	try {
		callback();
		return "accepted";
	} catch (error) {
		return error instanceof TypeError ? error.message : String(error);
	}
}

function show(label, callback) {
	console.log(label + ": " + refusal(callback));
}

const mark = Symbol("mark");

class Extended extends Array {}
class ExtendedError extends TypeError {}

show("change an original", () => (Math.max = 1));
show("change an original of an extended constructor", () => (Array.from = 1));
show("define an original", () => Object.defineProperty(Math, "max", { value: 1 }));
show("define originals", () => Object.defineProperties(Math, { max: { value: 1 } }));
show("reflect set an original", () => Reflect.set(Math, "max", 1));
show("reflect define an original", () =>
	Reflect.defineProperty(Object.keys, "name", { value: "x" }),
);
show("assign an original", () => Object.assign(Reflect, { get: 1 }));
show("define an original through a proxy", () =>
	Object.defineProperty(new Proxy(Math, {}), "max", { value: 1 }),
);
show("delete an original", () => delete Math.max);
show("reflect delete an original", () => Reflect.deleteProperty(Array, "from"));
show("delete an original through a proxy", () => delete new Proxy(Math, {}).max);

for (const [name, prototype] of Object.entries({
	Object: Object.prototype,
	Function: Function.prototype,
	Array: Array.prototype,
	String: String.prototype,
	Error: Error.prototype,
	TypeError: TypeError.prototype,
	Uint8Array: Uint8Array.prototype,
	TypedArray: Object.getPrototypeOf(Uint8Array.prototype),
	Generator: Object.getPrototypeOf(function* () {}).prototype,
	GeneratorFunction: Object.getPrototypeOf(function* () {}),
	ArrayIterator: Object.getPrototypeOf([].values()),
	Iterator: Iterator.prototype,
	PlainDate: Temporal.PlainDate.prototype,
	NumberFormat: Intl.NumberFormat.prototype,
	unscopables: Array.prototype[Symbol.unscopables],
})) {
	show("add to the prototype of " + name, () => (prototype.added = 1));
	show("define on the prototype of " + name, () =>
		Object.defineProperty(prototype, "added", { value: 1 }),
	);
}
show("add a symbol to a prototype", () => (Array.prototype[mark] = 1));
show("add an index to a prototype", () => (Array.prototype[0] = 1));
show("reflect set on a prototype", () => Reflect.set(Array.prototype, "added", 1));
show("reflect define on a prototype", () =>
	Reflect.defineProperty(Array.prototype, "added", { value: 1 }),
);
show("assign to a prototype", () => Object.assign(Array.prototype, { added: 1 }));
show("define on a prototype through a proxy", () =>
	Object.defineProperty(new Proxy(Array.prototype, {}), "added", { value: 1 }),
);

show("set a prototype", () => Object.setPrototypeOf(Math, null));
show("reflect set a prototype", () => Reflect.setPrototypeOf(TypeError, null));
show("set a prototype through a proxy", () =>
	Object.setPrototypeOf(new Proxy(Math, {}), null),
);
show("assign a prototype", () => (Math.__proto__ = null));

for (const key of ["then", "toJSON", "return", "throw", "toString", "constructor"])
	show("add " + key, () => (Math[key] = 1));
show("add an inherited static", () => (TypeError.captureStackTrace = 1));
show("add a well-known symbol", () => (JSON[Symbol.toPrimitive] = 1));
show("add @@hasInstance", () =>
	Object.defineProperty(Array, Symbol.hasInstance, { value: () => true }),
);

console.log(
	"unchanged: " + [Math.max(1, 2), Array.from("ab"), Extended.from("c")].join(),
);
console.log("instances: " + [[] instanceof Array, new ExtendedError() instanceof Error]);
