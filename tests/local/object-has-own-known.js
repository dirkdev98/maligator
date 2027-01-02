"use strict";

function ok(name, condition) {
	if (!condition) throw new Error("object-has-own-known failure: " + name);
}

function known(value, key) {
	return Object.hasOwn(value, key);
}

ok("own", known({ value: 1 }, "value"));
ok("inherited", !known(Object.create({ value: 1 }), "value"));
ok("string exotic", known("abc", 1));
ok(
	"missing arguments",
	(() => {
		try {
			known();
			return false;
		} catch (error) {
			return error instanceof TypeError;
		}
	})(),
);

let trapCalls = 0;
const proxy = new Proxy(
	{ value: 1 },
	{
		getOwnPropertyDescriptor(target, key) {
			trapCalls++;
			return Reflect.getOwnPropertyDescriptor(target, key);
		},
	},
);
ok("proxy trap", known(proxy, "value") && trapCalls === 1);

const key = {
	toString() {
		return "value";
	},
};
ok("key coercion", known({ value: 1 }, key));

function knownKeys(value) {
	return Object.keys(value);
}
ok("keys order", knownKeys({ 2: true, 1: true, later: true }).join(",") === "1,2,later");
ok("keys string exotic", knownKeys("abc").join(",") === "0,1,2");
let ownKeysCalls = 0;
const keysProxy = new Proxy(
	{ visible: 1 },
	{
		ownKeys(target) {
			ownKeysCalls++;
			return Reflect.ownKeys(target);
		},
	},
);
ok("keys proxy trap", knownKeys(keysProxy)[0] === "visible" && ownKeysCalls === 1);

function knownValues(value) {
	return Object.values(value);
}
let getterCalls = 0;
const getterValue = {
	get visible() {
		getterCalls++;
		return 17;
	},
};
Object.defineProperty(getterValue, "hidden", { value: 99, enumerable: false });
ok("values getter", knownValues(getterValue)[0] === 17 && getterCalls === 1);
let proxyGets = 0;
const valuesProxy = new Proxy(
	{ visible: 23 },
	{
		get(target, key, receiver) {
			proxyGets++;
			return Reflect.get(target, key, receiver);
		},
	},
);
ok("values proxy get", knownValues(valuesProxy)[0] === 23 && proxyGets === 1);

// The same question of the same kind of object, which has the name, inherits it or lacks it.
const parent = { inherited: 1 };
function ask(object, name) {
	let answers = "";
	for (let i = 0; i < 8; i++) answers += object.hasOwnProperty(name) ? "y" : "n";
	return answers;
}
function child() {
	const object = Object.create(parent);
	object.own = 1;
	return object;
}
for (let round = 0; round < 2; round++) {
	ok("own name", ask(child(), "own") === "yyyyyyyy");
	ok("inherited name", ask(child(), "inherited") === "nnnnnnnn");
	ok("name that arrives later", ask(child(), "later") === "nnnnnnnn");
	parent.later = 1;
	const object = child();
	object.later = 1;
	ok("added name", ask(object, "later") === "yyyyyyyy");
	delete object.own;
	ok("deleted name", ask(object, "own") === "nnnnnnnn");
	delete parent.later;
}
ok("accessor", ask({ get own() {} }, "own") === "yyyyyyyy");

// Symbols, of which classes and built-in objects have their own as well.
const label = Symbol.for("label");
class Labelled {
	static [label] = 1;
}
class Inheriting extends Labelled {}
class Computed {
	static get [label]() {
		throw new Error("read");
	}
}
for (let round = 0; round < 2; round++) {
	ok("own symbol", ask(Object.assign(child(), { [label]: 1 }), label) === "yyyyyyyy");
	ok("missing symbol", ask(child(), label) === "nnnnnnnn");
	for (const [name, value, answer] of [
		["class", Labelled, "yyyyyyyy"],
		["class that inherits it", Inheriting, "nnnnnnnn"],
		["class with a getter", Computed, "yyyyyyyy"],
		["built-in function", Math.max, "nnnnnnnn"],
		["array", [1], "nnnnnnnn"],
		["text", "text", "nnnnnnnn"],
		[
			"proxy that hides it",
			new Proxy(Labelled, { getOwnPropertyDescriptor() {} }),
			"nnnnnnnn",
		],
	])
		ok(`symbol of a ${name}`, ask(Object(value), label) === answer);
	Inheriting[label] = 2;
	ok("symbol that a class gets", ask(Inheriting, label) === "yyyyyyyy");
	delete Inheriting[label];
	ok("symbol that a class loses", ask(Inheriting, label) === "nnnnnnnn");
}

// Names of classes, which a store or a delete can change after a question.
class Named {
	static own = 1;
}
class Renamed extends Named {}
for (let round = 0; round < 2; round++) {
	ok("name of a class", ask(Named, "own") === "yyyyyyyy");
	ok("name that a class inherits", ask(Renamed, "own") === "nnnnnnnn");
	ok("prototype of a class", ask(Renamed, "prototype") === "yyyyyyyy");
	Renamed.own = 2;
	ok("name that a class gets", ask(Renamed, "own") === "yyyyyyyy");
	delete Renamed.own;
	ok("name that a class loses", ask(Renamed, "own") === "nnnnnnnn");
}
ok("well-known symbol", ask(Function.prototype, Symbol.hasInstance) === "yyyyyyyy");
ok("inherited well-known symbol", ask(Labelled, Symbol.hasInstance) === "nnnnnnnn");

console.log("object-has-own-known PASS");
