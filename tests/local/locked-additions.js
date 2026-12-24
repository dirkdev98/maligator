// Additions to built-ins behave as in Node, whose output is the reference. The file
// runs as a script, in strict and in sloppy mode, and through eval.
function show(label, ...values) {
	console.log(label + ": " + values.map(String).join(" "));
}

function attempt(callback) {
	try {
		return String(callback());
	} catch (error) {
		return error instanceof TypeError ? "TypeError" : String(error);
	}
}

function attributes(object, key) {
	const found = Object.getOwnPropertyDescriptor(object, key);
	if (found === undefined) return "absent";
	return ["writable", "enumerable", "configurable", "get", "set"]
		.filter((name) => found[name])
		.join("+");
}

const open = { writable: true, enumerable: true, configurable: true };
const targets = {
	"static method": Object.keys,
	"prototype method": Array.prototype.map,
	getter: Object.getOwnPropertyDescriptor(Map.prototype, "size").get,
	constructor: Array,
	"error constructor": RangeError,
	"typed array constructor": Uint8Array,
	symbol: Symbol,
	proxy: Proxy,
	namespace: Math,
	reflect: Reflect,
	"nested namespace": Temporal.Now,
	intl: Intl,
};
const ways = {
	assignment(target, key, value) {
		target[key] = value;
	},
	"Object.defineProperty"(target, key, value) {
		Object.defineProperty(target, key, { ...open, value });
	},
	"Object.defineProperties"(target, key, value) {
		Object.defineProperties(target, { [key]: { ...open, value } });
	},
	"Reflect.set"(target, key, value) {
		return Reflect.set(target, key, value);
	},
	"Reflect.defineProperty"(target, key, value) {
		return Reflect.defineProperty(target, key, { ...open, value });
	},
	"Object.assign"(target, key, value) {
		Object.assign(target, { [key]: value });
	},
	"proxy assignment"(target, key, value) {
		new Proxy(target, {})[key] = value;
	},
	"proxy definition"(target, key, value) {
		Object.defineProperty(new Proxy(target, {}), key, { ...open, value });
	},
};
const keys = ["added", Symbol("added"), Symbol.for("added"), 7];

function lifeOf(target, key, add) {
	const own = Reflect.ownKeys(target).length;
	const steps = [];
	add(target, key, { step: 1 });
	steps.push(target[key].step, key in target, attributes(target, key));
	steps.push(Reflect.ownKeys(target).length - own, Object.keys(target).length);
	add(target, key, { step: 2 });
	steps.push(target[key].step);
	Object.defineProperty(target, key, { value: 3, enumerable: false });
	steps.push(target[key], attributes(target, key), Object.keys(target).length);
	Object.defineProperty(target, key, { get: () => 4, configurable: true });
	steps.push(target[key], attributes(target, key));
	steps.push(delete target[key], target[key], key in target);
	return steps.join(",");
}

for (const [kind, target] of Object.entries(targets))
	for (const [way, add] of Object.entries(ways))
		for (const key of keys) show(kind + " by " + way, lifeOf(target, key, add));

// Attributes the program asked for bind it afterwards, as on any object.
Object.defineProperty(Math, "fixed", { value: 1 });
show("fixed attributes", attributes(Math, "fixed"));
show(
	"fixed assignment",
	attempt(() => {
		Math.fixed = 2;
		return Math.fixed;
	}),
);
show(
	"fixed deletion",
	attempt(() => delete Math.fixed),
);
show(
	"fixed reflection",
	Reflect.set(Math, "fixed", 2),
	Reflect.deleteProperty(Math, "fixed"),
	Reflect.defineProperty(Math, "fixed", { value: 2 }),
	Reflect.defineProperty(Math, "fixed", { value: 1 }),
);
show(
	"fixed definition",
	attempt(() => Object.defineProperty(Math, "fixed", { value: 2 })),
);

// A constructor hands its additions to the constructors that extend it.
Error.shared = "from Error";
show("inherited", TypeError.shared, Object.hasOwn(TypeError, "shared"));
TypeError.shared = "own";
show("shadowed", TypeError.shared, Error.shared, RangeError.shared);
delete TypeError.shared;
show("unshadowed", TypeError.shared);
delete Error.shared;
show("removed", TypeError.shared);
let received;
Object.defineProperty(Error, "channel", {
	configurable: true,
	get() {
		return this.name;
	},
	set(value) {
		received = this.name + value;
	},
});
RangeError.channel = "!";
show("inherited accessor", RangeError.channel, received);

class Stack extends Array {}
Array.capacity = 10;
Stack.capacity += 1;
show("extended constructor", Array.capacity, Stack.capacity);

// Reads compiled, cached or repeated while the name was absent.
const readLate = () => Math.late;
const readInherited = () => TypeError.late;
const readElement = (object, key) => object[key];
const callLate = () => (Reflect.late ? Reflect.late(2) : "none");
function readAll() {
	return [
		readLate(),
		readInherited(),
		readElement(Object.keys, "late"),
		callLate(),
		typeof Reflect.late,
		"late" in Math,
	].join(",");
}
function sumLate(rounds) {
	let sum = 0;
	for (let round = 0; round < rounds; round++) {
		if (round === rounds / 2) Math.weight = 1;
		if (round === (rounds * 3) / 4) Math.weight = 2;
		sum += Math.weight ?? 0;
		sum += Math.max(round & 1, 0);
	}
	return sum;
}
let before;
for (let round = 0; round < 200; round++) before = readAll();
show("before", before);
Math.late = 1;
Error.late = 2;
Object.keys.late = 3;
Reflect.late = (value) => value * 2;
for (let round = 0; round < 200; round++) before = readAll();
show("added", before);
Math.late = 4;
Error.late = 5;
Object.keys.late = 6;
Reflect.late = (value) => value * 3;
for (let round = 0; round < 200; round++) before = readAll();
show("changed", before);
delete Math.late;
delete Error.late;
delete Object.keys.late;
delete Reflect.late;
for (let round = 0; round < 200; round++) before = readAll();
show("deleted", before);
show("loop", sumLate(2000));

// What the program added is all that holds these objects.
for (let index = 0; index < 100; index++)
	Symbol["held" + index] = { index, list: [index, String(index)] };
let garbage = [];
for (let index = 0; index < 2000; index++) garbage.push({ index, text: "g" + index });
garbage = undefined;
let held = 0;
for (let index = 0; index < 100; index++) {
	const { index: own, list } = Symbol["held" + index];
	if (own === index && list[1] === String(index)) held++;
}
show("held", held);

show("originals", Math.max(1, 2), Array.from("ab"), Object.keys({ a: 1 }), Math.PI > 3);
show("extensible", Object.isExtensible(Math), Object.isExtensible(Array.from));

// The program can close a built-in itself, and then it refuses as in Node.
show("frozen", Object.isFrozen(Object.freeze(Math)), attributes(Math, "weight"));
show(
	"addition to frozen",
	attempt(() => {
		Math.tooLate = 1;
		return Math.tooLate;
	}),
);
show(
	"definition on frozen",
	Reflect.defineProperty(Math, "tooLate", { value: 1 }),
	Reflect.set(Math, "weight", 3),
	attempt(() => Object.defineProperty(Math, "tooLate", { value: 1 })),
);
