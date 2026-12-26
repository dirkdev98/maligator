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

class C {
	#v = 1;
	#double() {
		return this.#v * 2;
	}
	get #half() {
		return this.#v / 2;
	}
	set #half(value) {
		this.#v = value * 2;
	}
	read() {
		return this.#v;
	}
	write(value) {
		this.#v = value;
	}
	call() {
		return this.#double();
	}
	readAccessor() {
		return this.#half;
	}
	writeAccessor(value) {
		this.#half = value;
	}
	static has(object) {
		return #v in object;
	}
	static optional(object) {
		return object?.#v;
	}
	bound = this.read.bind(this);
	arrow = () => this.#v;
}
const c = new C();
const proxy = new Proxy(c, {});

observe("a direct read", () => c.read());
observe("a field through a proxy receiver", () => c.read.call(proxy));
observe("a field through a proxy method call", () => proxy.read());
observe("a write through a proxy receiver", () => proxy.write(2));
observe("a method through a proxy receiver", () => proxy.call());
observe("a getter through a proxy receiver", () => proxy.readAccessor());
observe("a setter through a proxy receiver", () => proxy.writeAccessor(2));
observe("an optional read through a proxy receiver", () => C.optional(proxy));
observe("a brand check of a proxy", () => C.has(proxy));
observe("a brand check of the target", () => C.has(c));
observe("a captured bound receiver", () => proxy.bound());
observe("a captured arrow receiver", () => proxy.arrow());
observe("a proxy that binds methods to its target", () =>
	new Proxy(c, {
		get(target, key) {
			const value = target[key];
			return typeof value === "function" ? value.bind(target) : value;
		},
	}).read(),
);
observe("a proxy trap doesn't see private names", () => {
	const keys = [];
	const watched = new Proxy(c, {
		get(target, key, receiver) {
			keys.push(key);
			return Reflect.get(target, key, receiver);
		},
	});
	try {
		watched.read();
	} catch {}
	return keys;
});
observe("an object that inherits from an instance", () => c.read.call(Object.create(c)));
observe("the same class evaluated twice", () => {
	const make = () =>
		class {
			#v = 1;
			static read(object) {
				return object.#v;
			}
		};
	const First = make();
	const Second = make();
	const instance = new First();
	const own = First.read(instance);
	let wrongBrand;
	try {
		Second.read(instance);
	} catch (error) {
		wrongBrand = error.name;
	}
	return [own, wrongBrand];
});

class Returned {
	constructor(object) {
		return object;
	}
}
class FieldOn extends Returned {
	#field = 1;
	static read(object) {
		return object.#field;
	}
	static has(object) {
		return #field in object;
	}
}
observe("a private field on a proxy of its own", () => {
	const stamped = new Proxy({}, {});
	new FieldOn(stamped);
	return [FieldOn.read(stamped), FieldOn.has(stamped)];
});
observe("the same private field twice", () => new FieldOn(new FieldOn({})));
observe("a write after the object is frozen", () => {
	const frozen = Object.freeze(new C());
	frozen.write(5);
	return frozen.read();
});
