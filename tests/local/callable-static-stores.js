"use strict";

// Stores into named own properties of functions and classes: static field counters,
// properties of plain functions, and the cases a shape row must leave to [[Set]].
const failures = [];
function check(label, actual, expected) {
	if (!Object.is(actual, expected))
		failures.push(`${label}: ${String(actual)} !== ${String(expected)}`);
}
function throwsTypeError(run) {
	try {
		run();
		return false;
	} catch (error) {
		return error instanceof TypeError;
	}
}

const ROUNDS = Number(process.argv[2] ?? 20000);

class Limits {
	static step = 2;
	static calls = 0;
	static last = null;
}
function limited(index) {
	Limits.calls = (Limits.calls + 1) & 15;
	Limits.last = { index };
	return Limits.step * (index & 1) + Limits.calls;
}
let work = 0;
for (let i = 0; i < ROUNDS; i++) work = (work + limited(i)) | 0;
check("class counter", Limits.calls, ROUNDS & 15);
check("class reference", Limits.last.index, ROUNDS - 1);
check("class work", work, expectedWork());
function expectedWork() {
	let calls = 0;
	let sum = 0;
	for (let i = 0; i < ROUNDS; i++) {
		calls = (calls + 1) & 15;
		sum = (sum + 2 * (i & 1) + calls) | 0;
	}
	return sum;
}

function tally() {}
tally.hits = 0;
for (let i = 0; i < ROUNDS; i++) tally.hits = tally.hits + 1;
check("function property", tally.hits, ROUNDS);

// One site sees several receivers after its row settles on the first.
function bump(target) {
	target.count = target.count + 1;
}
class Base {
	static count = 0;
}
class Derived extends Base {}
class Accessor {
	static #count = 10;
	static get count() {
		return Accessor.#count;
	}
	static set count(value) {
		Accessor.#count = value * 2;
	}
}
class Locked {
	static count = 5;
}
Object.defineProperty(Locked, "count", { writable: false });
class Removed {
	static count = 1;
}
delete Removed.count;
for (let i = 0; i < ROUNDS; i++) bump(Base);
check("base before subclass", Base.count, ROUNDS);
function readCount(target) {
	return target.count;
}
check("inherited read", readCount(Derived), ROUNDS);
bump(Base);
check("inherited read after base store", readCount(Derived), ROUNDS + 1);
bump(Derived);
check("subclass own property", Object.hasOwn(Derived, "count"), true);
check("subclass value", Derived.count, ROUNDS + 2);
check("base unchanged by subclass", Base.count, ROUNDS + 1);
bump(Accessor);
check("static setter", Accessor.count, 22);
check(
	"non-writable static",
	throwsTypeError(() => bump(Locked)),
	true,
);
check("non-writable value", Locked.count, 5);
bump(Removed);
check("deleted static", Removed.count, NaN);
check("deleted static enumerable", Object.keys(Removed).join(), "count");

// `prototype` is an own property a fresh function installs lazily, so a row that
// overwrote another function's `prototype` must not turn it into an addition.
function replacePrototype(fn, value) {
	fn.prototype = value;
}
function first() {}
first.prototype;
const shared = { kind: "shared" };
replacePrototype(first, shared);
replacePrototype(first, shared);
function second() {}
replacePrototype(second, shared);
const descriptor = Object.getOwnPropertyDescriptor(second, "prototype");
check("lazy prototype value", descriptor.value, shared);
check("lazy prototype enumerable", descriptor.enumerable, false);
check("lazy prototype keys", Object.keys(second).join(), "");
class Fixed {}
check(
	"class prototype",
	throwsTypeError(() => replacePrototype(Fixed, shared)),
	true,
);
check(
	"class name",
	throwsTypeError(() => (Fixed.name = "Other")),
	true,
);

// Closures of one definition start on the definition's storage.
function make() {
	return function counter() {};
}
const a = make();
const b = make();
function tag(fn, value) {
	fn.tag = value;
}
for (let i = 0; i < 4; i++) tag(a, i);
check("closure own property", a.tag, 3);
check("sibling closure untouched", b.tag, undefined);
check("sibling closure keys", Object.keys(b).join(), "");

if (failures.length > 0) {
	console.log("callable-static-stores FAIL");
	for (const failure of failures) console.log(failure);
} else {
	console.log("callable-static-stores PASS");
}
