const mode = process.argv[2];
const target = {
	tag: "receiver",
	collect(prefix, ...values) {
		return [this.tag, prefix, values.length, values[0], values[1]];
	},
};
const suffix = mode === "holey" ? [, 7] : [];
let iterable = suffix;
let visits = 0;
function* replacement() {
	visits++;
	yield "replacement";
}
class Derived extends Array {
	*[Symbol.iterator]() {
		yield "subclass";
	}
}
const iteratorPrototype = Object.getPrototypeOf(suffix.values());
const originalNext = iteratorPrototype.next;
const originalIterator = Array.prototype[Symbol.iterator];
if (mode === "own" || mode === "noncallable-own") suffix[Symbol.iterator] = replacement;
if (mode === "subclass") iterable = new Derived();
if (mode === "prototype") Array.prototype[Symbol.iterator] = replacement;
if (mode === "next") {
	iteratorPrototype.next = function () {
		return visits++ === 0 ? { value: "next", done: false } : { done: true };
	};
}
if (mode.startsWith("noncallable")) target.collect = null;
let result;
try {
	result = target.collect("prefix", ...iterable);
} catch (error) {
	result = error.name;
} finally {
	if (mode === "next") iteratorPrototype.next = originalNext;
	if (mode === "prototype") Array.prototype[Symbol.iterator] = originalIterator;
}
console.log(JSON.stringify([result, visits]));
