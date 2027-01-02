"use strict";

// Public symbol-keyed data properties live in shapes like string keys, while
// reflection keeps the specified [[OwnPropertyKeys]] order: integer indices, then
// strings, then symbols, each in insertion order. Symbols that cannot join a shape
// (accessors, hidden ones, those after a table symbol) stay in the overflow table
// behind every shaped symbol.
const results = [];

function same(actual, expected) {
	return (
		actual.length === expected.length &&
		actual.every((value, index) => value === expected[index])
	);
}

function check(name, ok) {
	results.push([name, ok]);
}

const s1 = Symbol("s1");
const s2 = Symbol("s2");
const s3 = Symbol("s3");

// A request tagged once per routing step, as router 2.3.0 tags every request with
// its matched route, and saves and restores the tag around nested dispatch. The
// first argument sets the request count: the site-cache counter test runs many,
// while the GC stress runs, which collect at every safepoint, keep the default.
const matchedRoute = Symbol("matchedRoute");
const requestPrototype = Object.create({
	header(name) {
		return this.headers[name];
	},
});
function restore(obj, ...props) {
	const vals = props.map((prop) => obj[prop]);
	return () => {
		for (let i = 0; i < props.length; i++) obj[props[i]] = vals[i];
	};
}
const REQUESTS = Number(process.argv[2] ?? 200);
let checksum = 0;
for (let index = 0; index < REQUESTS; index++) {
	const req = Object.create(requestPrototype);
	req.url = "/r/" + (index & 7);
	req.headers = { host: "h" };
	const done = restore(req, "baseUrl", "params", matchedRoute);
	for (let layer = 0; layer < 4; layer++) {
		req[matchedRoute] = "/r/:id" + layer;
		req.params = { id: index };
	}
	checksum += req[matchedRoute].length + req.header("host").length + req.params.id;
	done();
	checksum += req[matchedRoute] === undefined ? 1 : 0;
}
check("tagged request loop", checksum === REQUESTS * 9 + (REQUESTS * (REQUESTS - 1)) / 2);

const ordered = { a: 1 };
ordered[s1] = 1;
ordered.b = 2;
Object.defineProperty(ordered, s2, {
	value: 2,
	writable: true,
	configurable: true,
});
ordered[s3] = 3;
ordered.c = 3;
ordered[0] = 0;
check(
	"own keys list indices, strings, then symbols in insertion order",
	same(Reflect.ownKeys(ordered), ["0", "a", "b", "c", s1, s2, s3]) &&
		same(Object.getOwnPropertySymbols(ordered), [s1, s2, s3]) &&
		same(Reflect.ownKeys(new Proxy(ordered, {})), ["0", "a", "b", "c", s1, s2, s3]),
);
check(
	"string enumerations skip symbols",
	same(Object.keys(ordered), ["0", "a", "b", "c"]) &&
		same(Object.values(ordered), [0, 1, 2, 3]) &&
		Object.entries(ordered).length === 4 &&
		JSON.stringify(ordered) === '{"0":0,"a":1,"b":2,"c":3}',
);
const forIn = [];
for (const key in ordered) forIn.push(key);
check("for-in lists strings only", same(forIn, ["0", "a", "b", "c"]));
check(
	"descriptors keep their attributes",
	Object.getOwnPropertyDescriptor(ordered, s1).enumerable &&
		Object.getOwnPropertyDescriptor(ordered, s1).writable &&
		!Object.prototype.propertyIsEnumerable.call(ordered, s2) &&
		same(Reflect.ownKeys(Object.getOwnPropertyDescriptors(ordered)), [
			"0",
			"a",
			"b",
			"c",
			s1,
			s2,
			s3,
		]),
);
const spread = { ...ordered };
const assigned = Object.assign({}, ordered);
check(
	"spread and Object.assign copy enumerable strings, then symbols",
	same(Reflect.ownKeys(spread), ["0", "a", "b", "c", s1, s3]) &&
		same(Reflect.ownKeys(assigned), ["0", "a", "b", "c", s1, s3]) &&
		spread[s3] === 3 &&
		assigned[s1] === 1,
);

const accessor = { a: 1 };
let getterCalls = 0;
Object.defineProperty(accessor, s1, {
	get() {
		getterCalls++;
		return "got";
	},
	enumerable: true,
	configurable: true,
});
accessor[s2] = 2;
accessor.b = 2;
check(
	"a symbol after a symbol accessor follows it",
	same(Reflect.ownKeys(accessor), ["a", "b", s1, s2]) &&
		accessor[s1] === "got" &&
		getterCalls === 1 &&
		accessor[s2] === 2,
);

const deleted = { a: 1 };
deleted[s1] = 1;
deleted[s2] = 2;
deleted.b = 2;
delete deleted[s1];
const afterDelete = same(Reflect.ownKeys(deleted), ["a", "b", s2]) && !(s1 in deleted);
deleted[s1] = 5;
check(
	"a deleted symbol goes last when re-added",
	afterDelete &&
		same(Reflect.ownKeys(deleted), ["a", "b", s2, s1]) &&
		deleted[s1] === 5 &&
		Object.hasOwn(deleted, s1),
);

const redefined = { a: 1 };
redefined[s1] = 1;
redefined[s2] = 2;
Object.defineProperty(redefined, s1, { enumerable: false });
redefined[s3] = 3;
check(
	"hiding a shaped symbol keeps its position",
	same(Reflect.ownKeys(redefined), ["a", s1, s2, s3]) &&
		same(Reflect.ownKeys({ ...redefined }), ["a", s2, s3]) &&
		redefined[s1] === 1,
);

const frozen = { a: 1 };
frozen[s1] = 1;
Object.freeze(frozen);
let frozenThrew = false;
try {
	frozen[s1] = 2;
} catch (error) {
	frozenThrew = error instanceof TypeError;
}
const sealed = { a: 1 };
sealed[s1] = 1;
Object.seal(sealed);
sealed[s1] = 3;
check(
	"freezing and sealing cover shaped symbols",
	frozenThrew &&
		frozen[s1] === 1 &&
		Object.isFrozen(frozen) &&
		!Object.getOwnPropertyDescriptor(frozen, s1).writable &&
		Object.isSealed(sealed) &&
		sealed[s1] === 3 &&
		!Reflect.deleteProperty(sealed, s1),
);

function readS1(value) {
	return value[s1];
}
function writeS1(value, next) {
	value[s1] = next;
}
let warm = 0;
for (let round = 0; round < 64; round++) {
	const fresh = { a: round };
	writeS1(fresh, round);
	writeS1(fresh, round + 1);
	warm += readS1(fresh);
}
const tableHeld = { a: 1 };
Object.defineProperty(tableHeld, s2, { value: 2, writable: true, configurable: true });
writeS1(tableHeld, 7);
writeS1(tableHeld, 8);
check(
	"warm symbol sites serve shaped and table-held receivers",
	warm === (64 * 65) / 2 &&
		readS1(tableHeld) === 8 &&
		same(Reflect.ownKeys(tableHeld), ["a", s2, s1]),
);

const base = {};
base[s1] = "p";
const child = Object.create(base);
child.a = 1;
let inheritedReads = "";
for (let round = 0; round < 64; round++) inheritedReads = readS1(child);
base[s1] = "q";
const updated = readS1(child);
writeS1(child, "c");
const own = readS1(child);
delete child[s1];
check(
	"inherited shaped symbols stay current",
	inheritedReads === "p" && updated === "q" && own === "c" && readS1(child) === "q",
);

const setterHits = [];
const guarded = Object.create({
	set [s1](value) {
		setterHits.push(value);
	},
});
const readOnly = Object.create(Object.freeze({ [s1]: "fixed" }));
let readOnlyThrew = false;
for (let round = 0; round < 3; round++) writeS1(guarded, round);
try {
	writeS1(readOnly, "changed");
} catch (error) {
	readOnlyThrew = error instanceof TypeError;
}
check(
	"inherited setters and read-only symbols intercept stores",
	same(setterHits, [0, 1, 2]) &&
		!Object.hasOwn(guarded, s1) &&
		readOnlyThrew &&
		readS1(readOnly) === "fixed" &&
		!Object.hasOwn(readOnly, s1),
);

const registered = { a: 1 };
registered[Symbol.for("shape.registered")] = 1;
check(
	"registered symbols key shaped properties",
	registered[Symbol.for("shape.registered")] === 1 &&
		same(Object.getOwnPropertySymbols(registered), [Symbol.for("shape.registered")]),
);

// A class that says what it is under a symbol that its module reads from another one.
const keys = { kind: Symbol.for("shape.kind") };
class Figure {
	static [keys.kind] = "figure";
	static label = "a figure";
	static [s2]() {
		return `method of ${this.label}`;
	}
}
class Circle extends Figure {
	static [keys.kind] = "circle";
}
class Square extends Figure {}
class Fixed {
	static [keys.kind] = "fixed";
	static {
		Object.defineProperty(this, keys.kind, { writable: false });
	}
}
class Computed {
	static label = "computed";
	static get [keys.kind]() {
		return `read ${this.label}`;
	}
}
const kindOf = (target) => target[keys.kind];
const figures = [Figure, Circle, Square, Fixed, Computed, class {}];
const kindsOf = () => figures.map(kindOf).join();
const firstKinds = [kindsOf(), kindsOf(), kindsOf()];
Figure[keys.kind] = "changed";
let fixedThrew = false;
try {
	Fixed[keys.kind] = "changed";
} catch (error) {
	fixedThrew = error instanceof TypeError;
}
const changedKinds = kindsOf();
delete Circle[keys.kind];
Square[keys.kind] = "square";
check(
	"static symbol fields answer for the class that has them",
	same(firstKinds, Array(3).fill("figure,circle,figure,fixed,read computed,")) &&
		changedKinds === "changed,circle,changed,fixed,read computed," &&
		fixedThrew &&
		kindsOf() === "changed,changed,square,fixed,read computed," &&
		Circle[s2]() === "method of a figure",
);
check(
	"static symbols come after the names of a class and keep their attributes",
	same(Reflect.ownKeys(Figure).slice(-3), ["label", s2, keys.kind]) &&
		same(Object.keys(Figure), ["label"]) &&
		Object.getOwnPropertyDescriptor(Figure, keys.kind).enumerable &&
		!Object.getOwnPropertyDescriptor(Figure, s2).enumerable &&
		same(Object.getOwnPropertySymbols(Circle), []),
);

class Holder {
	#hidden = 1;
	constructor() {
		this.a = 1;
		this[s1] = 2;
		this.b = 3;
	}
	hidden() {
		return this.#hidden;
	}
}
const holder = new Holder();
check(
	"private fields stay hidden next to shaped symbols",
	same(Reflect.ownKeys(holder), ["a", "b", s1]) &&
		holder.hidden() === 1 &&
		holder[s1] === 2,
);

const wide = {};
const wideSymbols = [];
for (let index = 0; index < 80; index++) {
	const symbol = Symbol("wide" + index);
	wideSymbols.push(symbol);
	wide[symbol] = index;
	wide["k" + index] = index;
}
check(
	"wide objects keep symbol order past the shape limit",
	same(Object.getOwnPropertySymbols(wide), wideSymbols) &&
		Reflect.ownKeys(wide).length === 160 &&
		wide[wideSymbols[79]] === 79,
);

const minted = [];
for (let index = 0; index < 1500; index++) {
	const value = { a: index };
	value[Symbol("minted")] = index;
	minted.push(value);
}
const late = Symbol("late");
const lateFirst = { a: 1 };
lateFirst[late] = 1;
lateFirst[s1] = 2;
const residentFirst = { a: 1 };
residentFirst[s1] = 1;
residentFirst[late] = 2;
check(
	"symbols past the shape budget keep their order",
	minted.every(
		(value, index) =>
			Object.getOwnPropertySymbols(value).length === 1 &&
			value[Object.getOwnPropertySymbols(value)[0]] === index,
	) &&
		same(Reflect.ownKeys(lateFirst), ["a", late, s1]) &&
		same(Reflect.ownKeys(residentFirst), ["a", s1, late]) &&
		lateFirst[s1] === 2 &&
		residentFirst[late] === 2,
);

const array = [1];
array[s1] = 1;
function namedFunction() {}
namedFunction[s1] = 1;
check(
	"arrays and functions keep symbols after their strings",
	same(Reflect.ownKeys(array), ["0", "length", s1]) &&
		same(Reflect.ownKeys(namedFunction).slice(-1), [s1]),
);

let passed = 0;
for (const [name, ok] of results) {
	if (ok) passed++;
	else console.log("FAIL: " + name);
}
console.log("RESULT " + passed + "/" + results.length);
