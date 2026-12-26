// Prints one JSON line per case: its name and its result or the name of the error it throws.
function observe(name, run) {
	let result;
	try {
		result = run();
	} catch (error) {
		result = error.name;
	}
	console.log(JSON.stringify([name, result ?? null]));
}
function errorName(run) {
	try {
		return run();
	} catch (error) {
		return error.name;
	}
}

class Returned {
	constructor(object) {
		return object;
	}
}
class Methods {
	#calls = [];
	#add(value) {
		this.#calls.push(value);
		return this.#calls.length;
	}
	get #size() {
		return this.#calls.length;
	}
	set #size(value) {
		this.#calls.length = value;
	}
	get #onlyRead() {
		return "read";
	}
	set #onlyWritten(value) {
		this.#calls.push(value);
	}
	add(value) {
		return this.#add(value);
	}
	update() {
		this.#size += 2;
		const old = this.#size++;
		this.#size ||= 7;
		this.#size &&= this.#size - 1;
		return [old, this.#size, this.#onlyRead];
	}
	static call(object, argument) {
		return object.#add(argument());
	}
	static optional(object) {
		return [object?.#add(1), object?.#size];
	}
	static optionalCall(object) {
		return object.#add?.(1);
	}
	static tagged(object) {
		return object.#add`text`;
	}
	static read(object) {
		return object.#add;
	}
	static size(object) {
		return object.#size;
	}
	static resize(object, value) {
		object.#size = value();
	}
	static assign(object, value) {
		object.#add = value();
	}
	static writeReadOnly(object) {
		object.#onlyRead = 1;
	}
	static readWriteOnly(object) {
		return object.#onlyWritten;
	}
	static updateReadOnly(object) {
		object.#onlyRead += 1;
	}
	static has(object) {
		return [#add in object, #size in object, #onlyWritten in object, #calls in object];
	}
	static destructure(object, source) {
		[object.#size] = source;
		({ size: object.#onlyWritten } = { size: "written" });
		return object.#calls;
	}
	static remove(object) {
		return delete object.add;
	}
}
const one = new Methods();
observe("a call through a public method", () => [one.add("a"), one.add("b")]);
observe("compound assignments of an accessor", () => one.update());
observe("a call on another instance", () => Methods.call(new Methods(), () => 1));
observe("the check comes before the arguments", () => {
	const seen = [];
	return [
		errorName(() => Methods.call({}, () => seen.push("argument"))),
		seen.length,
		errorName(() => Methods.resize({}, () => seen.push("value"))),
		errorName(() => Methods.assign({}, () => seen.push("value"))),
		errorName(() => Methods.assign(one, () => seen.push("value"))),
		seen.length,
	];
});
observe("optional chains", () => [
	Methods.optional(null),
	Methods.optional(new Methods()),
	Methods.optionalCall(new Methods()),
	errorName(() => Methods.optional({})),
	errorName(() => Methods.optionalCall({})),
]);
observe("a tagged template", () => Methods.tagged(new Methods()));
observe("one function for all instances", () => {
	const method = Methods.read(one);
	return [
		method === Methods.read(new Methods()),
		method.name,
		method.length,
		"prototype" in method,
	];
});
observe("a method that was read runs with any receiver", () => {
	const method = Methods.read(one);
	return [
		errorName(() => method.call({}, 1)),
		errorName(() => method(1)),
		method.call(new Methods(), 1),
	];
});
observe("an accessor without the other half", () => [
	errorName(() => Methods.writeReadOnly(one)),
	errorName(() => Methods.readWriteOnly(one)),
	errorName(() => Methods.updateReadOnly(one)),
]);
observe("in", () => [
	Methods.has(one),
	Methods.has({}),
	Methods.has(Object.create(one)),
	Methods.has(Methods),
	...[null, undefined, 1, "text", Symbol.iterator].map((value) =>
		errorName(() => Methods.has(value)),
	),
]);
observe("other receivers", () =>
	[null, undefined, 1, "text", {}, Methods, Object.create(one), new Proxy(one, {})].map(
		(value) => [
			errorName(() => Methods.call(value, () => 1)),
			errorName(() => Methods.size(value)),
			errorName(() => Methods.resize(value, () => 1)),
			errorName(() => Methods.assign(value, () => 1)),
		],
	),
);
observe(
	"patterns that write to setters",
	() => Methods.destructure(new Methods(), [3]).length,
);
observe("a private name is no property", () => {
	const object = Object.assign({}, one);
	return [
		Reflect.ownKeys(one),
		Reflect.ownKeys(object),
		Methods.has(object),
		JSON.stringify(one),
		Methods.remove(one),
	];
});

class Stamp extends Returned {
	#one() {
		return 1;
	}
	get #two() {
		return 2;
	}
	static sum(object) {
		return object.#one() + object.#two;
	}
	static has(object) {
		return #one in object;
	}
}
for (const [name, make] of [
	["a plain object", () => ({ x: 1 })],
	["a frozen object", () => Object.freeze({ x: 1 })],
	["a proxy", () => new Proxy({}, {})],
	["an array", () => [1, 2]],
	["a function", () => () => 1],
	["an object without a prototype", () => Object.create(null)],
	[
		"an object with a table of properties",
		() => {
			const object = {};
			for (let index = 0; index < 2000; index++) object[`key${index}`] = index;
			delete object.key7;
			return object;
		},
	],
])
	observe(`stamping ${name}`, () => {
		const object = make();
		const before = Stamp.has(object);
		const result = new Stamp(object) === object;
		return [
			before,
			result,
			Stamp.sum(object),
			errorName(() => new Stamp(object)),
			Stamp.sum(object),
		];
	});
observe("stamping a proxy leaves its target alone", () => {
	const target = {};
	const proxy = new Proxy(target, {});
	new Stamp(proxy);
	return [Stamp.has(proxy), Stamp.has(target)];
});
observe("a stamp twice leaves the fields of the second time out", () => {
	let count = 0;
	class Counted extends Returned {
		#method() {}
		field = ++count;
	}
	const object = {};
	new Counted(object);
	return [errorName(() => new Counted(object)), count, object.field];
});

observe("methods are there before the first field", () => {
	class Early {
		first = [this.#method(), this.#accessor, #method in this];
		#field = this.#method() + 1;
		#method() {
			return 1;
		}
		get #accessor() {
			return "accessor";
		}
		last = this.#field;
	}
	const { first, last } = new Early();
	return [first, last];
});
observe("a base constructor comes before the methods of a subclass", () => {
	const seen = [];
	class Base {
		constructor() {
			seen.push(errorName(() => this.probe()));
			seen.push(Derived.has(this));
		}
		#shared() {
			return "base";
		}
		base() {
			return this.#shared();
		}
	}
	class Derived extends Base {
		constructor(early) {
			if (early) seen.push(errorName(() => this.#shared()));
			super();
			seen.push(this.#shared(), this.base(), (() => this.#shared())());
		}
		#shared() {
			return "derived";
		}
		probe() {
			return this.#shared();
		}
		static has(object) {
			return #shared in object;
		}
	}
	new Derived(true);
	seen.push(Derived.has(new Base()));
	return seen;
});
observe("a class that is evaluated twice", () => {
	const make = (value) =>
		class {
			#method() {
				return value;
			}
			static call(object) {
				return object.#method();
			}
			static read(object) {
				return object.#method;
			}
		};
	const First = make(1);
	const Second = make(2);
	return [
		First.call(new First()),
		Second.call(new Second()),
		errorName(() => First.call(new Second())),
		First.read(new First()) === Second.read(new Second()),
	];
});

class Static {
	static #count = 0;
	static #next(step) {
		return (this.#count += step);
	}
	static get #current() {
		return this.#count;
	}
	static set #current(value) {
		this.#count = value;
	}
	static before = [this.#next(1), Static.#next(2)];
	static {
		this.#current = this.#current + 10;
	}
	static step() {
		return Static.#next(1);
	}
	static inherited() {
		return this.#next(1);
	}
	static has(object) {
		return #next in object;
	}
	static read() {
		return Static.#next;
	}
	#method() {
		return Static.#next(100);
	}
	call() {
		return this.#method();
	}
}
observe("static methods", () => [
	Static.before,
	Static.step(),
	Static.has(Static),
	Static.has(new Static()),
	new Static().call(),
	Static.read().name,
]);
observe("a subclass lacks the static methods", () => {
	class Sub extends Static {}
	return [errorName(() => Sub.inherited()), Static.has(Sub), Sub.step()];
});

observe("this of a class or function inside a method", () => {
	class Outer {
		#method() {
			return "outer";
		}
		#nested() {
			class Inner {
				static value = errorName(() => this.#method());
				field = errorName(() => this.#method());
				#other() {
					return errorName(() => this.#method());
				}
				other() {
					return this.#other();
				}
				static {
					this.block = errorName(() => this.#method());
				}
			}
			const plain = function () {
				return errorName(() => this.#method());
			};
			const literal = {
				method() {
					return errorName(() => this.#method());
				},
			};
			const arrow = () => () => this.#method();
			return [
				Inner.value,
				Inner.block,
				new Inner().field,
				new Inner().other(),
				plain.call({}),
				plain.call(this),
				literal.method(),
				arrow()(),
			];
		}
		run() {
			return this.#nested();
		}
	}
	return new Outer().run();
});
observe("a shadowed name", () => {
	class Outer {
		#name() {
			return "outer";
		}
		run() {
			class Inner {
				#name = "inner";
				read(outer) {
					return [this.#name, errorName(() => outer.#name)];
				}
			}
			return [new Inner().read(this), this.#name()];
		}
	}
	return new Outer().run();
});
observe("closures made in a computed key", () => {
	let call;
	let same;
	class Keyed {
		[((call = (object) => object.#late()), "key")]() {}
		#late() {
			return "late";
		}
		get #accessor() {
			return "accessor";
		}
		static [((same = (object) => [object.#accessor, #late in object]), "other")] = 1;
	}
	const direct = errorName(
		() =>
			class {
				#method() {}
				[{}.#method] = 1;
			},
	);
	return [call(new Keyed()), same(new Keyed()), errorName(() => call({})), direct];
});
observe("generators and async methods", () => {
	const seen = [];
	class Suspended {
		*#items(count) {
			for (let index = 0; index < count; index++) yield this.#scale(index);
		}
		#scale(value) {
			return value * 10;
		}
		async #wait(value) {
			await null;
			return this.#scale(value);
		}
		all() {
			return [...this.#items(3)];
		}
		wait() {
			return this.#wait(4);
		}
	}
	const suspended = new Suspended();
	suspended.wait().then((value) => console.log(JSON.stringify(["later", value])));
	return [suspended.all(), seen];
});
observe("arguments, defaults and spreads", () => {
	class Passes {
		#join(first, second = this.#fallback(), ...rest) {
			return [first, second, rest.length, arguments.length];
		}
		#fallback() {
			return "default";
		}
		run(...values) {
			return [this.#join(1), this.#join(...values), this.#join.apply(this, values)];
		}
	}
	return new Passes().run(1, 2, 3, 4);
});
observe("a stack trace names the functions", () => {
	class Traced {
		#fail() {
			throw new Error("failed");
		}
		get #reads() {
			return this.#fail();
		}
		static #start(object) {
			return object.#reads;
		}
		static run() {
			return Traced.#start(new Traced());
		}
	}
	try {
		return Traced.run();
	} catch ({ stack }) {
		return stack
			.split("\n")
			.slice(1, 5)
			.map((line) => /at (?:get )?[^(]*?(#?\w+) \(/.exec(line)?.[1]);
	}
});
observe("many methods and many shapes", () => {
	class Many {
		constructor(extra) {
			for (let index = 0; index < extra; index++) this[`p${index}`] = index;
		}
		#a() {
			return 1;
		}
		#b() {
			return this.#a() + 1;
		}
		#c() {
			return this.#b() + 1;
		}
		run() {
			return this.#c() + this.#b();
		}
	}
	class More extends Many {
		#a() {
			return 10;
		}
		more() {
			return this.#a() + this.run();
		}
	}
	let sum = 0;
	for (let index = 0; index < 3000; index++)
		sum += index % 3 === 0 ? new Many(index % 7).run() : new More(index % 40).more();
	return sum;
});
