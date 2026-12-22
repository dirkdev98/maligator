// Prints one JSON line per case: its name and its result or the name of the error it throws.
import { runInNewContext } from "node:vm";

function observe(name, run) {
	let result;
	try {
		result = run();
	} catch (error) {
		result = error.name;
	}
	console.log(JSON.stringify([name, result ?? null]));
}

const evaluate = runInNewContext("(source) => (0, eval)(source)");
const foreign = evaluate(
	"({ Array, Function, Map, Object, RangeError, TypeError, Uint8Array })",
);
const local = { Array, Function, Map, Object, RangeError, TypeError, Uint8Array };
/** Which realm's `name` intrinsic the object inherits from. */
function realmOf(object, name) {
	const prototype = Object.getPrototypeOf(object);
	if (prototype === local[name].prototype) return "local";
	return prototype === foreign[name].prototype ? "foreign" : "other";
}
const bind = Function.prototype.bind;
const intrinsics = Object.keys(local).filter((name) => name !== "Function");
const realms = (newTarget) =>
	intrinsics
		.map((name) => realmOf(Reflect.construct(local[name], [], newTarget), name))
		.join();

const primitivePrototype = evaluate("(function F() {})");
primitivePrototype.prototype = 0;
observe("a foreign constructor with a primitive prototype", () =>
	realms(primitivePrototype),
);
observe("a foreign constructor bound in this realm", () =>
	realms(bind.call(evaluate("(function () {})"))),
);
observe("a foreign class bound in this realm", () =>
	realms(bind.call(evaluate("(class {})"))),
);
observe("a local constructor bound in the foreign realm", () =>
	realms(foreign.Function.prototype.bind.call(function () {})),
);
observe("a foreign constructor bound twice behind a proxy", () => {
	const bound = bind.call(evaluate("(function () {})"));
	return realms(foreign.Function.prototype.bind.call(new Proxy(bound, {})));
});
observe("a bound foreign constructor with a prototype of its own", () => {
	const bound = bind.call(evaluate("(function () {})"));
	const prototype = {};
	bound.prototype = prototype;
	return Object.getPrototypeOf(Reflect.construct(Array, [], bound)) === prototype;
});
observe("a proxy that hides a foreign constructor's prototype", () =>
	realms(
		new Proxy(evaluate("(function () {})"), {
			get: (target, key) => (key === "prototype" ? undefined : target[key]),
		}),
	),
);
observe("a proxy revoked while its prototype is read", () => {
	const { proxy, revoke } = Proxy.revocable(evaluate("(function () {})"), {
		get(target, key) {
			if (key === "prototype") revoke();
		},
	});
	return realms(proxy);
});
observe("a bound foreign constructor inherits from the foreign Function", () =>
	realmOf(bind.call(evaluate("(function () {})")), "Function"),
);
observe("new of a bound foreign constructor", () => {
	const constructor = evaluate(
		"(function F(...args) { this.target = new.target === F; this.args = args.join(); })",
	);
	const bound = bind.call(constructor, null, 1);
	const made = new bound(2);
	return [
		made,
		Object.getPrototypeOf(made) === constructor.prototype,
		made instanceof bound,
	];
});
observe("new of a bound foreign constructor with a primitive prototype", () =>
	realmOf(new (bind.call(primitivePrototype))(), "Object"),
);
observe("a local class that extends a bound foreign constructor", () => {
	const Bound = bind.call(evaluate("(function () { this.target = new.target; })"));
	Bound.prototype = {};
	class Local extends Bound {}
	const made = new Local();
	return [made.target === Local, Object.getPrototypeOf(made) === Local.prototype];
});
observe("a bound foreign sloppy function takes the foreign global object", () => {
	const receiver = bind.call(evaluate("(function () { return this; })"), undefined)();
	return [receiver === globalThis, receiver.Array === foreign.Array];
});
observe("a foreign class called without new throws in its own realm", () => {
	try {
		bind.call(evaluate("(class {})"))();
	} catch (error) {
		return realmOf(error, "TypeError");
	}
});
observe("a foreign exception keeps its identity through a bound constructor", () => {
	const thrown = {};
	const thrower = evaluate("(function (value) { throw value; })");
	try {
		new (bind.call(thrower, null, thrown))();
	} catch (error) {
		return error === thrown;
	}
});

observe("an array whose constructor is the foreign Array", () => {
	const list = [1, 2];
	list.constructor = foreign.Array;
	return [
		realmOf(
			list.map((value) => value),
			"Array",
		),
		realmOf(list.concat([3]), "Array"),
	];
});
observe("a foreign array through a local method", () =>
	realmOf(
		Array.prototype.map.call(new foreign.Array(1, 2), (value) => value),
		"Array",
	),
);
observe("a foreign array through its own method", () =>
	realmOf(
		new foreign.Array(1, 2).map((value) => value),
		"Array",
	),
);
observe("a subclass of the foreign Array keeps its species", () => {
	class List extends foreign.Array {}
	const list = List.of(1, 2).map((value) => value);
	return [list instanceof List, list.length, realmOf(List.prototype, "Array")];
});
observe("a bound foreign Array as species", () => {
	const list = [1, 2];
	list.constructor = { [Symbol.species]: bind.call(foreign.Array) };
	return realmOf(
		list.map((value) => value),
		"Array",
	);
});
observe("a private brand belongs to one realm's class", () => {
	const source = "(class { #v = 1; static read(object) { return object.#v; } })";
	const Local = (0, eval)(source);
	const Foreign = evaluate(source);
	const outcome = [Foreign.read(new Foreign())];
	try {
		Foreign.read(new Local());
	} catch (error) {
		outcome.push(realmOf(error, "TypeError"));
	}
	return outcome;
});
